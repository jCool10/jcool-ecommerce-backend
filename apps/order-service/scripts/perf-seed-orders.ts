import { Pool } from 'pg';
import { EPOCH_MS, NODE_BITS, SEQUENCE_BITS } from '@jcool/id-codec';
import { SCRIPTS_NODE_ID } from '@jcool/id-generator';

// Grows `orders` and `order_items` to a size where the order lists' plans mean something: every
// row is built inside Postgres by generate_series, so ten million orders take minutes, not hours.
//
// Order `i` is fully determined by `i`: its buyer, status, lines, and the slot its timestamp falls
// in. Re-running with a larger SCALE therefore tops up, skipping the orders already there. The
// slot comes from a Weyl sequence over SLOTS, a bijection, so no two orders share a millisecond and
// any prefix of `i` spreads across the whole window instead of piling up at one end.
//
// Ids use the snowflake layout from each row's own timestamp, on the node reserved for scripts,
// which no id-service replica can lease. Buyers are synthetic ids stamped in the first 100 ms after
// the epoch, which no real account carries. Every order's idempotency key starts with `perf-`, so
// `--clean` never touches a real one. Nothing here mints, so the scripts' mint lock is not taken: two
// runs at once compute the same ids and skip each other's rows.

const KEY_PREFIX = 'perf-';
const USERS = 100_000;
const SLOTS = 2 ** 26;
// Odd, so i -> i * WEYL mod SLOTS is a bijection; close to SLOTS / golden ratio, so it spreads evenly.
const WEYL = 41_475_327;
const AVERAGE_MONTH_MS = 2_629_746_000;
const MAX_SCALE = 50_000_000;
const MAX_MONTHS = 120;
const CHUNK = 100_000;
const CLEAN_USER_SLICE = 2_000;

const TIMESTAMP_SHIFT = SEQUENCE_BITS + NODE_BITS;
const NODE_PART = SCRIPTS_NODE_ID << SEQUENCE_BITS;

function intEnv(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be an integer in 1..${max}, got "${raw}"`);
  }
  return parsed;
}

// The skewed buyer of order i: a cubed uniform draw, so user 0 holds about USERS^(-1/3) of all orders
// (21.5k of a million) and most buyers hold a handful.
const buyerIndexSql = (i: string) =>
  `floor(${USERS} * power(((${i} * 1103515245 + 12345) % ${SLOTS})::float8 / ${SLOTS}, 3))::bigint`;

const userIdSql = (u: string) =>
  `(((1 + ${u} / ${2 ** SEQUENCE_BITS}) << ${TIMESTAMP_SHIFT}) | ${NODE_PART} | (${u} % ${2 ** SEQUENCE_BITS}))`;

// Order 0 lands in bucket 0 (PAID), so the anchor row is never one the retention sweep deletes.
const STATUS_SQL = `CASE
  WHEN bucket < 70 THEN 'PAID' WHEN bucket < 80 THEN 'EXPIRED' WHEN bucket < 88 THEN 'CANCELLED'
  WHEN bucket < 92 THEN 'REFUNDED' WHEN bucket < 95 THEN 'REJECTED' WHEN bucket < 98 THEN 'FAILED'
  ELSE 'PENDING' END::order_status`;

const skuSql = (i: string, j: string) => `((${i} * 31 + ${j}) % 5000)`;
const unitPriceSql = (sku: string) => `(10000 + (${sku} % 500) * 1000)`;
const quantitySql = (i: string, j: string) => `(1 + (${i} + ${j}) % 3)`;

const INSERT_CHUNK = `
WITH src AS (
  SELECT i,
         $3::bigint - ((i * ${WEYL}) % ${SLOTS}) * $4::bigint AS ms,
         ${buyerIndexSql('i')} AS u,
         (i * 2246822519) % 100 AS bucket,
         (i * 7919) % 1000 AS micros,
         1 + i % 3 AS lines
  FROM generate_series($1::bigint, $2::bigint) AS i
), placed AS (
  INSERT INTO orders (id, user_id, status, currency, total_amount, idempotency_key, placed_at, finalized_at, created_at, updated_at)
  SELECT ((ms - ${EPOCH_MS}) << ${TIMESTAMP_SHIFT}) | ${NODE_PART},
         ${userIdSql('u')},
         status, 'VND',
         (SELECT sum(${unitPriceSql(skuSql('i', 'j'))} * ${quantitySql('i', 'j')}) FROM generate_series(1, lines) AS j),
         '${KEY_PREFIX}' || i,
         ts,
         CASE WHEN status = 'PENDING' THEN NULL ELSE ts + interval '10 minutes' END,
         ts, ts
  FROM src,
       LATERAL (SELECT timestamptz '${new Date(EPOCH_MS).toISOString()}'
                       + ((ms - ${EPOCH_MS}) * 1000 + micros) * interval '1 microsecond' AS ts) AS stamp,
       LATERAL (SELECT ${STATUS_SQL} AS status) AS s
  ON CONFLICT DO NOTHING
  RETURNING id, created_at, substr(idempotency_key, ${KEY_PREFIX.length + 1})::bigint AS i
), added_items AS (
  INSERT INTO order_items (id, order_id, sku_id, product_name, unit_price, quantity, created_at, updated_at)
  SELECT placed.id + j, placed.id,
         ${userIdSql(skuSql('placed.i', 'j'))},
         'Perf product ' || ${skuSql('placed.i', 'j')},
         ${unitPriceSql(skuSql('placed.i', 'j'))},
         ${quantitySql('placed.i', 'j')},
         placed.created_at, placed.created_at
  FROM placed, generate_series(1, 1 + placed.i % 3) AS j
  RETURNING 1
)
SELECT (SELECT count(*) FROM placed)::int AS orders, (SELECT count(*) FROM added_items)::int AS items`;

// Orders 0 and 1 pin the window an earlier run chose: order 0 sits at its end and order 1 one Weyl
// step back. A top-up must reuse both, whatever MONTHS says now, or its rows would land on the
// existing ones' milliseconds. Read from the ids, which carry the millisecond exactly.
async function existingWindow(pool: Pool): Promise<{ endMs: number; slotMs: number } | null> {
  const { rows } = await pool.query<{ key: string; ms: string }>(
    `SELECT idempotency_key AS key, ((id >> ${TIMESTAMP_SHIFT}) + ${EPOCH_MS})::text AS ms FROM orders
     WHERE (user_id = ${userIdSql(buyerIndexSql('0'))} AND idempotency_key = $1)
        OR (user_id = ${userIdSql(buyerIndexSql('1'))} AND idempotency_key = $2)`,
    [`${KEY_PREFIX}0`, `${KEY_PREFIX}1`],
  );
  const msOf = new Map(rows.map((row) => [row.key, Number(row.ms)]));
  const endMs = msOf.get(`${KEY_PREFIX}0`);
  const stepMs = msOf.get(`${KEY_PREFIX}1`);
  return endMs === undefined || stepMs === undefined ? null : { endMs, slotMs: (endMs - stepMs) / WEYL };
}

async function seed(pool: Pool, scale: number, months: number): Promise<void> {
  const existing = await existingWindow(pool);
  const endMs = existing?.endMs ?? Date.now();
  const spanMs = Math.min(months * AVERAGE_MONTH_MS, endMs - EPOCH_MS - 1);
  const slotMs = existing?.slotMs ?? Math.floor(spanMs / SLOTS);
  if (slotMs < 1) throw new Error(`the window since the id epoch is too short for ${SLOTS} slots`);
  if (existing && existing.slotMs !== Math.floor(spanMs / SLOTS)) {
    console.log(`MONTHS=${months} ignored: topping up keeps the window of the orders already seeded`);
  }
  const from = new Date(endMs - slotMs * (SLOTS - 1)).toISOString();
  const clamped = !existing && spanMs < months * AVERAGE_MONTH_MS;
  console.log(
    `Seeding ${scale} orders between ${from} and ${new Date(endMs).toISOString()}` +
      (clamped ? ` (MONTHS=${months} clamped to the id epoch)` : ''),
  );

  const startedAt = Date.now();
  let orders = 0;
  let items = 0;
  for (let start = 0; start < scale; start += CHUNK) {
    const end = Math.min(start + CHUNK, scale) - 1;
    const { rows } = await pool.query<{ orders: number; items: number }>(INSERT_CHUNK, [start, end, endMs, slotMs]);
    orders += rows[0].orders;
    items += rows[0].items;
    const secs = (Date.now() - startedAt) / 1000;
    console.log(`  ${end + 1}/${scale} scanned, ${orders} orders and ${items} items added (${secs.toFixed(0)}s)`);
  }
  await pool.query('ANALYZE orders');
  await pool.query('ANALYZE order_items');
  console.log(`Done: ${orders} orders and ${items} items added; orders already there were skipped. Tables analyzed.`);
}

async function clean(pool: Pool): Promise<void> {
  let orders = 0;
  for (let lo = 0; lo < USERS; lo += CLEAN_USER_SLICE) {
    const hi = Math.min(lo + CLEAN_USER_SLICE, USERS) - 1;
    // A user-id range rides the user index, and the key prefix keeps any real order out of it.
    const res = await pool.query(
      `DELETE FROM orders WHERE user_id BETWEEN ${userIdSql(String(lo))} AND ${userIdSql(String(hi))}
       AND idempotency_key LIKE $1`,
      [`${KEY_PREFIX}%`],
    );
    orders += res.rowCount ?? 0;
  }
  await pool.query('ANALYZE orders');
  await pool.query('ANALYZE order_items');
  console.log(`Cleaned ${orders} perf orders and their items (idempotency_key LIKE '${KEY_PREFIX}%').`);
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required');
  if (process.env.NODE_ENV === 'production') {
    throw new Error('perf-seed-orders refuses to run with NODE_ENV=production');
  }
  const pool = new Pool({ connectionString, max: 1 });
  try {
    if (process.argv.includes('--clean')) {
      await clean(pool);
      return;
    }
    await seed(pool, intEnv('SCALE', 1_000_000, MAX_SCALE), intEnv('MONTHS', 12, MAX_MONTHS));
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('Order perf seed failed:', error);
  process.exit(1);
});

import * as argon2 from 'argon2';
import { Pool } from 'pg';
import { normalizeEmail, type NormalizedEmail } from '@jcool/kernel';
import { UuidV7Generator } from '@jcool/platform/identity';

// Grows `users` and its unique-email index to a target row count WITHOUT going through the API, so
// the benchmark can read index size / cache residency / autovacuum behavior at scale. Every row
// shares one email prefix, so `--clean` can never delete a real account.
//
// Batched multi-row INSERT rather than COPY, to avoid a pg-copy-streams dependency.

const EMAIL_PREFIX = 'loadtest+';
const EMAIL_DOMAIN = 'loadtest.jcool.local';
// One shared hash: throwaway rows never log in, but the column must hold a real-length value or
// table/index size measurements are dishonest.
const SEED_PASSWORD = 'loadtest-throwaway-not-a-real-secret';

// Normalized at the source so the row's id, the unique index and `--clean` all see the same bytes.
function emailFor(i: number): NormalizedEmail {
  return normalizeEmail(`${EMAIL_PREFIX}${i}@${EMAIL_DOMAIN}`);
}

function intArg(name: string, fallback: number): number {
  const flag = process.argv.find((a) => a.startsWith(`--${name}=`));
  const raw = flag ? flag.split('=')[1] : process.env[name.toUpperCase()];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

function insertOf(ids: UuidV7Generator, hash: string, start: number, size: number): { sql: string; params: unknown[] } {
  const values: string[] = [];
  const params: unknown[] = [];
  for (let r = 0; r < size; r++) {
    const base = r * 3;
    values.push(`($${base + 1}, $${base + 2}, $${base + 3})`);
    const email = emailFor(start + r);
    params.push(ids.next(), email, hash);
  }
  return {
    sql: `INSERT INTO users (id, email, password_hash) VALUES ${values.join(',')} ON CONFLICT (email) DO NOTHING`,
    params,
  };
}

async function insertAll(
  pool: Pool,
  hash: string,
  count: number,
  batch: number,
  onInserted: (size: number) => void,
): Promise<void> {
  const ids = new UuidV7Generator();
  for (let start = 0; start < count; start += batch) {
    const size = Math.min(batch, count - start);
    const { sql, params } = insertOf(ids, hash, start, size);
    await pool.query(sql, params);
    onInserted(size);
  }
}

async function clean(pool: Pool): Promise<void> {
  const res = await pool.query(`DELETE FROM users WHERE email LIKE $1`, [`${EMAIL_PREFIX}%`]);
  console.log(`Cleaned ${res.rowCount ?? 0} synthetic user rows (email LIKE '${EMAIL_PREFIX}%').`);
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required to run the bulk seeder');
  if (process.env.NODE_ENV === 'production') {
    throw new Error('seed-users-bulk refuses to run with NODE_ENV=production (writes/deletes throwaway rows)');
  }

  const pool = new Pool({ connectionString, max: 4 });
  try {
    if (process.argv.includes('--clean')) {
      await clean(pool);
      return;
    }

    const count = intArg('count', 200_000);
    const batch = Math.max(1, Math.min(intArg('batch', 2_000), 20_000)); // ×3 params stays under pg's 65535 cap
    const hash = await argon2.hash(SEED_PASSWORD);

    const startedAt = Date.now();
    let inserted = 0;
    await insertAll(pool, hash, count, batch, (size) => {
      inserted += size;
      if (inserted % (batch * 20) === 0 || inserted === count) {
        const secs = (Date.now() - startedAt) / 1000;
        console.log(`  ${inserted}/${count} rows (${Math.round(inserted / Math.max(secs, 0.001))} rows/s)`);
      }
    });
    const secs = (Date.now() - startedAt) / 1000;
    console.log(
      `Bulk seed complete: ${inserted} synthetic users in ${secs.toFixed(1)}s ` +
        `(${Math.round(inserted / Math.max(secs, 0.001))} rows/s). Prefix '${EMAIL_PREFIX}', domain '${EMAIL_DOMAIN}'.`,
    );
    console.log(`Clean up later with: pnpm seed:users:bulk --clean`);
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('Bulk seed failed:', error);
  process.exit(1);
});

/**
 * Catalog + cart seeder at a scale where the Postgres planner has a real choice: below a few hundred
 * rows a Seq Scan is always cheapest, so anything measured against the demo seed is an artifact.
 * Prefixed natural keys + ON CONFLICT DO NOTHING mean a re-run tops up and `--clean` can never take
 * a real product with it.
 *
 * `--clean` does NOT remove what a load run produces — orders, outbox rows, the
 * accounts k6 registers. For a true reset: `docker compose down -v` then `npm run db:migrate`.
 *
 * Leaves Redis alone: the public read path is cached behind a generation counter only an admin write
 * bumps, so an app already serving pre-seed pages keeps serving them — the final log line says how.
 *
 * The perf account itself lives in user-service (`db:seed:perf-user` there); its id is read back
 * over HTTP, the way any client learns it, so user-service must be running.
 *
 * Stock lives in the inventory-service: its `db:seed` gives every variant the public catalog lists a
 * level, so it runs after this seed and the cache bump the final log line asks for.
 */
import 'dotenv/config';
import { and, eq, inArray, like, notInArray, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { type ScriptsMint, withScriptsMintLock } from '../src/shared/infrastructure/database/scripts-mint-lock';
import {
  categories,
  prices,
  productImages,
  productVariants,
  products,
} from '../src/modules/product/infrastructure/catalog/schema/catalog.schema';
import { mediaAssets } from '../src/modules/media/infrastructure/schema/media.schema';
import { CATALOG_CACHE_VERSION_KEY } from '../src/modules/product/infrastructure/catalog/catalog-cache.keys';
import { cartItems, carts } from '../src/modules/cart/infrastructure/schema/cart.schema';

const CATEGORY_SLUG_PREFIX = 'perf-cat-';
const PRODUCT_SLUG_PREFIX = 'perf-prod-';
const SKU_PREFIX = 'PERF-';
const IMAGE_KEY_PREFIX = 'perf/';
const PERF_USER_EMAIL = 'perf@loadtest.jcool.local';

// Same default as user-service's seed; overridable because the account authenticates over HTTP.
function perfUserPassword(): string {
  return process.env.PERF_USER_PASSWORD ?? 'perf-load-not-a-real-secret';
}

async function perfUserId(): Promise<string> {
  const base = process.env.USER_SERVICE_URL ?? 'http://localhost:3002';
  const login = await fetch(new URL('/auth/login', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: PERF_USER_EMAIL, password: perfUserPassword() }),
  });
  if (!login.ok) {
    throw new Error(
      `Perf user login at ${base} answered ${login.status}; run \`pnpm --filter @jcool/user-service db:seed:perf-user\` first`,
    );
  }
  const { accessToken } = (await login.json()) as { accessToken: string };
  const me = await fetch(new URL('/auth/me', base), { headers: { authorization: `Bearer ${accessToken}` } });
  if (!me.ok) throw new Error(`GET ${base}/auth/me answered ${me.status}`);
  return ((await me.json()) as { id: string }).id;
}

const CATEGORY_COUNT = 20;
// Two archived categories give the public read path rows it must filter out — without them the
// category join never rejects anything and the plan is unrealistically clean.
const ARCHIVED_CATEGORIES = 2;
// Rows per INSERT. Widest table is products at 7 bound columns, so 1000 rows stays far under
// Postgres' 65535-parameter cap while keeping the statement count low.
const CHUNK = 1000;
const CURRENCY = 'VND';

type Db = NodePgDatabase<Record<string, never>>;

function intEnv(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  // `Number`, not `parseInt`: parseInt('20abc') is 20, so a typo would silently seed the wrong scale.
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be an integer in 1..${max}, got "${raw}"`);
  }
  return parsed;
}

function* chunks<T>(rows: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < rows.length; i += size) {
    yield rows.slice(i, i + size);
  }
}

// ~90% ACTIVE with a tail of DRAFT/ARCHIVED, so a partial index on ACTIVE is measurably smaller
// than the table instead of covering all of it.
function statusFor(i: number): 'ACTIVE' | 'DRAFT' | 'ARCHIVED' {
  const bucket = i % 20;
  if (bucket === 18) return 'DRAFT';
  if (bucket === 19) return 'ARCHIVED';
  return 'ACTIVE';
}

// The list page sorts by (created_at DESC, id DESC). Rows all sharing one defaultNow() timestamp
// would collapse that sort to a tiebreak on id and hide what the composite index is for, so
// timestamps are spread backwards, one minute apart, deterministically.
function createdAtFor(i: number, epoch: number): Date {
  return new Date(epoch - i * 60_000);
}

function variantCountFor(i: number): number {
  return (i % 3) + 1;
}

function imageCountFor(i: number): number {
  return (i % 3) + 1;
}

function priceFor(i: number): number {
  return 50_000 + (i % 500) * 1_000;
}

async function seedCategories(db: Db, mint: ScriptsMint): Promise<Map<string, string>> {
  const rows = Array.from({ length: CATEGORY_COUNT }, (_, i) => ({
    id: mint(),
    name: `Perf Category ${i}`,
    slug: `${CATEGORY_SLUG_PREFIX}${i}`,
    archivedAt: i < ARCHIVED_CATEGORIES ? new Date() : null,
  }));
  await db.insert(categories).values(rows).onConflictDoNothing();

  const stored = await db
    .select({ id: categories.id, slug: categories.slug })
    .from(categories)
    .where(like(categories.slug, `${CATEGORY_SLUG_PREFIX}%`));
  return new Map(stored.map((c) => [c.slug, c.id]));
}

async function seedProducts(
  db: Db,
  mint: ScriptsMint,
  scale: number,
  categoryIds: Map<string, string>,
): Promise<Map<string, string>> {
  const epoch = Date.now();
  const rows = Array.from({ length: scale }, (_, i) => {
    const categorySlug = `${CATEGORY_SLUG_PREFIX}${i % CATEGORY_COUNT}`;
    const categoryId = categoryIds.get(categorySlug);
    if (!categoryId) throw new Error(`Seed precondition failed: category ${categorySlug} not found`);
    return {
      id: mint(),
      name: `Perf Product ${i}`,
      slug: `${PRODUCT_SLUG_PREFIX}${i}`,
      description: `Synthetic catalog row ${i} for database performance measurement.`,
      status: statusFor(i),
      categoryId,
      createdAt: createdAtFor(i, epoch),
    };
  });

  for (const chunk of chunks(rows, CHUNK)) {
    await db.insert(products).values(chunk).onConflictDoNothing();
  }

  const stored = await db
    .select({ id: products.id, slug: products.slug })
    .from(products)
    .where(like(products.slug, `${PRODUCT_SLUG_PREFIX}%`));
  return new Map(stored.map((p) => [p.slug, p.id]));
}

async function seedVariants(
  db: Db,
  mint: ScriptsMint,
  scale: number,
  productIds: Map<string, string>,
): Promise<string[]> {
  const rows: { id: string; sku: string; name: string; productId: string }[] = [];
  for (let i = 0; i < scale; i++) {
    const productId = productIds.get(`${PRODUCT_SLUG_PREFIX}${i}`);
    if (!productId) throw new Error(`Seed precondition failed: product ${PRODUCT_SLUG_PREFIX}${i} not found`);
    for (let v = 0; v < variantCountFor(i); v++) {
      rows.push({
        id: mint(),
        sku: `${SKU_PREFIX}${i}-${v}`,
        name: `Perf Product ${i} / Variant ${v}`,
        productId,
      });
    }
  }

  for (const chunk of chunks(rows, CHUNK)) {
    await db.insert(productVariants).values(chunk).onConflictDoNothing();
  }

  // Ordered so `priceFor(i)` maps the same price onto the same SKU on every run — an unordered
  // read-back would make the price distribution differ between otherwise identical seeds.
  const stored = await db
    .select({ id: productVariants.id })
    .from(productVariants)
    .where(like(productVariants.sku, `${SKU_PREFIX}%`))
    .orderBy(productVariants.sku);
  return stored.map((v) => v.id);
}

async function seedPrices(db: Db, mint: ScriptsMint, variantIds: readonly string[]): Promise<void> {
  const priceRows = variantIds.map((variantId, i) => ({
    id: mint(),
    variantId,
    currency: CURRENCY,
    amountMinor: priceFor(i),
  }));
  for (const chunk of chunks(priceRows, CHUNK)) {
    await db.insert(prices).values(chunk).onConflictDoNothing();
  }
}

// Rows only: the reads sign an image's URL without asking the bucket, so no object is uploaded and
// `storage:verify` reports every one of these as missing.
async function seedImages(
  db: Db,
  mint: ScriptsMint,
  scale: number,
  productIds: Map<string, string>,
  uploadedBy: string,
): Promise<number> {
  const links = Array.from({ length: scale }, (_, i) =>
    Array.from({ length: imageCountFor(i) }, (_, position) => ({
      productId: productIds.get(`${PRODUCT_SLUG_PREFIX}${i}`)!,
      storageKey: `${IMAGE_KEY_PREFIX}${i}-${position}.webp`,
      position,
    })),
  ).flat();

  for (const chunk of chunks(links, CHUNK)) {
    await db
      .insert(mediaAssets)
      .values(
        chunk.map(({ storageKey }) => ({
          id: mint(),
          storageKey,
          contentType: 'image/webp',
          sizeBytes: 120_000,
          status: 'ATTACHED' as const,
          uploadedBy,
        })),
      )
      .onConflictDoNothing();
  }
  const stored = await db
    .select({ id: mediaAssets.id, storageKey: mediaAssets.storageKey })
    .from(mediaAssets)
    .where(like(mediaAssets.storageKey, `${IMAGE_KEY_PREFIX}%`));
  const assetIds = new Map(stored.map((asset) => [asset.storageKey, asset.id]));

  for (const chunk of chunks(links, CHUNK)) {
    await db
      .insert(productImages)
      .values(
        chunk.map(({ productId, storageKey, position }) => ({
          id: mint(),
          productId,
          assetId: assetIds.get(storageKey)!,
          position,
        })),
      )
      .onConflictDoNothing();
  }
  return links.length;
}

// The cart is deliberately fat, so `GET /cart` shows the per-line SKU fan-out.
async function seedPerfUserCart(db: Db, mint: ScriptsMint, userId: string, cartLines: number): Promise<number> {
  await db.insert(carts).values({ id: mint(), userId }).onConflictDoNothing();
  const [cart] = await db.select({ id: carts.id }).from(carts).where(eq(carts.userId, userId));
  if (!cart) throw new Error(`Seed precondition failed: cart for ${PERF_USER_EMAIL} not found`);

  // Priced, live SKUs only: an unpriced or archived line still renders, but it would not exercise
  // the price lookup the fan-out is being measured on.
  const lineSkus = await db
    .select({ id: productVariants.id })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .innerJoin(categories, eq(products.categoryId, categories.id))
    .innerJoin(prices, eq(prices.variantId, productVariants.id))
    .where(
      sql`${products.status} = 'ACTIVE' and ${categories.archivedAt} is null and ${productVariants.sku} like ${`${SKU_PREFIX}%`}`,
    )
    .orderBy(productVariants.sku)
    .limit(cartLines);
  if (lineSkus.length < cartLines) {
    throw new Error(`Seed precondition failed: need ${cartLines} priced ACTIVE SKUs, found ${lineSkus.length}`);
  }

  const wanted = lineSkus.map((sku) => sku.id);
  for (const chunk of chunks(
    wanted.map((skuId, i) => ({ id: mint(), cartId: cart.id, skuId, quantity: (i % 3) + 1 })),
    CHUNK,
  )) {
    await db.insert(cartItems).values(chunk).onConflictDoNothing();
  }

  // A previous run at a larger CART_LINES leaves extra lines that ON CONFLICT DO NOTHING will not
  // remove. Cart-view cost is linear in line count, so a cart that silently kept 100 lines when 30
  // were asked for would be measured against the wrong workload.
  await db.delete(cartItems).where(and(eq(cartItems.cartId, cart.id), notInArray(cartItems.skuId, wanted)));

  const [{ value: lines }] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(cartItems)
    .where(eq(cartItems.cartId, cart.id));
  return lines;
}

async function clean(db: Db): Promise<void> {
  const perfVariants = await db
    .select({ id: productVariants.id })
    .from(productVariants)
    .where(like(productVariants.sku, `${SKU_PREFIX}%`));
  const variantIds = perfVariants.map((v) => v.id);

  // cart_items cascade from carts. The account itself is user-service's to remove.
  const userId = await perfUserId().catch((error: unknown) => {
    console.warn(`Perf cart left in place, its owner could not be looked up: ${String(error)}`);
    return null;
  });
  if (userId) await db.delete(carts).where(eq(carts.userId, userId));

  // Children before parents. Their stock levels stay in the inventory-service, where nothing reads a
  // level whose variant is gone.
  for (const chunk of chunks(variantIds, CHUNK)) {
    await db.delete(prices).where(inArray(prices.variantId, chunk));
  }
  const perfAssets = db
    .select({ id: mediaAssets.id })
    .from(mediaAssets)
    .where(like(mediaAssets.storageKey, `${IMAGE_KEY_PREFIX}%`));
  await db.delete(productImages).where(inArray(productImages.assetId, perfAssets));
  await db.delete(mediaAssets).where(like(mediaAssets.storageKey, `${IMAGE_KEY_PREFIX}%`));
  await db.delete(productVariants).where(like(productVariants.sku, `${SKU_PREFIX}%`));
  await db.delete(products).where(like(products.slug, `${PRODUCT_SLUG_PREFIX}%`));
  await db.delete(categories).where(like(categories.slug, `${CATEGORY_SLUG_PREFIX}%`));

  console.log(
    `Cleaned synthetic perf rows (${variantIds.length} SKUs, prefix '${SKU_PREFIX}' / '${PRODUCT_SLUG_PREFIX}').`,
  );
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required to run the perf seed');
  // Coarse guard only — it reads the runtime flag, not the target, so a DATABASE_URL pointed
  // somewhere real still passes. Point this at a throwaway database, never a shared one.
  if (process.env.NODE_ENV === 'production') {
    throw new Error('perf-seed refuses to run with NODE_ENV=production (throwaway data only)');
  }

  const pool = new Pool({ connectionString, max: 4 });
  const db = drizzle(pool);

  try {
    if (process.argv.includes('--clean')) {
      await clean(db);
      return;
    }

    // Every row is materialized in memory before insert, so the ceiling is Node's heap, not
    // Postgres — an unbounded SCALE OOMs the script long before the database objects.
    const scale = intEnv('SCALE', 20_000, 1_000_000);
    const cartLines = intEnv('CART_LINES', 30, 10_000);
    const startedAt = Date.now();

    const userId = await perfUserId();
    const lines = await withScriptsMintLock(pool, async (mint) => {
      const categoryIds = await seedCategories(db, mint);
      console.log(`  categories: ${categoryIds.size}`);
      const productIds = await seedProducts(db, mint, scale, categoryIds);
      console.log(`  products:   ${productIds.size}`);
      const variantIds = await seedVariants(db, mint, scale, productIds);
      console.log(`  variants:   ${variantIds.length}`);
      await seedPrices(db, mint, variantIds);
      console.log(`  prices:     ${variantIds.length}`);
      console.log(`  images:     ${await seedImages(db, mint, scale, productIds, userId)}`);
      return seedPerfUserCart(db, mint, userId, cartLines);
    });
    console.log(`  cart:       ${lines} lines for ${PERF_USER_EMAIL} (user ${userId})`);

    // Autovacuum has not run yet, so without this the planner still describes the pre-seed table
    // and every EXPLAIN taken afterwards is read off stats for data that is no longer there.
    await db.execute(
      sql`analyze categories, products, product_variants, prices, media_assets, product_images, carts, cart_items`,
    );
    console.log('  analyzed:   planner stats refreshed');

    const secs = (Date.now() - startedAt) / 1000;
    console.log(
      `\nPerf seed complete in ${secs.toFixed(1)}s (SCALE=${scale}, CART_LINES=${cartLines}).\n` +
        `Login as ${PERF_USER_EMAIL} (password from PERF_USER_PASSWORD, or the script's default).\n` +
        `Drop the catalog cache generation before measuring — a direct write does not invalidate it,\n` +
        `so reads keep being served from the generation cached before this seed:\n` +
        `  docker compose exec redis redis-cli DEL ${CATALOG_CACHE_VERSION_KEY}\n` +
        `then give the new SKUs stock: pnpm --filter @jcool/inventory-service db:seed\n` +
        `Remove the synthetic rows with: npm run db:seed:perf -- --clean`,
    );
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('Perf seed failed:', error);
  process.exit(1);
});

import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../../../src/shared/infrastructure/database/drizzle.tokens';
import * as schema from '../../../src/shared/infrastructure/database/schema';
import { testId } from '@jcool/testing/entity-ids';

// Direct inserts (mirroring seed.ts) so a fixture doesn't depend on the write API.
let seq = 0;
const uniq = (): string => `${Date.now()}-${seq++}`;

export interface TestCategory {
  id: string;
  slug: string;
}

export interface TestProductOptions {
  categoryId?: string;
  status?: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  priceMinor?: number; // integer smallest units (VND đồng)
  currency?: string;
  // Overridable so a relevance test can put known words in the fields the search index ranks on.
  // The slug stays generated either way, keeping products unique however they are named.
  name?: string;
  description?: string;
  sku?: string;
}

export interface TestProduct {
  categoryId: string;
  productId: string;
  name: string;
  slug: string;
  variantId: string;
  sku: string;
  priceId: string;
  priceMinor: number;
}

export async function createTestCategory(app: INestApplication, name = 'Test Category'): Promise<TestCategory> {
  const db = app.get<DrizzleDB>(DRIZZLE);
  const suffix = uniq();
  const [category] = await db
    .insert(schema.categories)
    .values({ id: testId(), name: `${name} ${suffix}`, slug: `test-category-${suffix}` })
    .returning();
  return { id: category.id, slug: category.slug };
}

// Direct update rather than the admin endpoint, which refuses to archive a category that still
// has products, and a category with products is the case worth testing.
export async function archiveTestCategory(app: INestApplication, categoryId: string): Promise<void> {
  const db = app.get<DrizzleDB>(DRIZZLE);
  await db.update(schema.categories).set({ archivedAt: new Date() }).where(eq(schema.categories.id, categoryId));
}

export async function createTestProduct(app: INestApplication, options: TestProductOptions = {}): Promise<TestProduct> {
  const db = app.get<DrizzleDB>(DRIZZLE);
  const suffix = uniq();
  const priceMinor = options.priceMinor ?? 199_000;

  const categoryId = options.categoryId ?? (await createTestCategory(app)).id;

  const [product] = await db
    .insert(schema.products)
    .values({
      id: testId(),
      name: options.name ?? `Test Product ${suffix}`,
      slug: `test-product-${suffix}`,
      description: options.description ?? 'Fixture product',
      status: options.status ?? 'ACTIVE',
      categoryId,
    })
    .returning();

  const [variant] = await db
    .insert(schema.productVariants)
    .values({
      id: testId(),
      sku: options.sku ?? `TEST-SKU-${suffix}`,
      name: `Test Variant ${suffix}`,
      productId: product.id,
    })
    .returning();

  const [price] = await db
    .insert(schema.prices)
    .values({ id: testId(), variantId: variant.id, currency: options.currency ?? 'VND', amountMinor: priceMinor })
    .returning();

  return {
    categoryId,
    productId: product.id,
    name: product.name,
    slug: product.slug,
    variantId: variant.id,
    sku: variant.sku,
    priceId: price.id,
    priceMinor,
  };
}

// Direct writes rather than the admin endpoints, for the same reason as `archiveTestCategory`: the
// write API refuses some of these, and the refused state is exactly what the cart and order suites
// need to arrange: a line whose product went away, or whose price moved after the snapshot.

export async function archiveProduct(app: INestApplication, productId: string): Promise<void> {
  const db = app.get<DrizzleDB>(DRIZZLE);
  await db.update(schema.products).set({ status: 'ARCHIVED' }).where(eq(schema.products.id, productId));
}

export async function repriceSku(app: INestApplication, variantId: string, amountMinor: number): Promise<void> {
  const db = app.get<DrizzleDB>(DRIZZLE);
  await db.update(schema.prices).set({ amountMinor }).where(eq(schema.prices.variantId, variantId));
}

export interface SeedProductsOptions {
  categoryId?: string;
  status?: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
}

// Variants/prices are omitted on purpose: the public list left-joins them, so a product appears on
// ACTIVE status + a live category alone.
export async function seedProducts(
  app: INestApplication,
  count: number,
  options: SeedProductsOptions = {},
): Promise<{ categoryId: string; productIds: string[] }> {
  const db = app.get<DrizzleDB>(DRIZZLE);
  const suffix = uniq();
  const categoryId = options.categoryId ?? (await createTestCategory(app)).id;
  const status = options.status ?? 'ACTIVE';

  const values = Array.from({ length: count }, (_, i) => ({
    id: testId(),
    name: `Seed Product ${suffix} ${i}`,
    slug: `seed-product-${suffix}-${i}`,
    description: null,
    status,
    categoryId,
  }));

  const rows = await db.insert(schema.products).values(values).returning({ id: schema.products.id });
  return { categoryId, productIds: rows.map((row) => row.id) };
}

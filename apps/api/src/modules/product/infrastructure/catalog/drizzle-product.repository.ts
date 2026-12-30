import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { isRoutableId } from '@jcool/id-codec';
import { DRIZZLE, type DrizzleDB, type DrizzleTx } from '@shared/infrastructure/database';
import { categories, prices, productImages, productVariants, products } from './schema/catalog.schema';
import type { Product, ProductStatus } from '../../domain/catalog/entities';
import { SALE_CURRENCY } from '../../domain/catalog/sale-currency';
import type {
  CategoryView,
  FindManyActiveCriteria,
  FindManyActiveResult,
  ProductRepositoryPort,
  ProductSearchState,
  ProductSearchStatePort,
} from '../../application/catalog/ports';
import type { SkuView } from '../../application/public/product-sku-query.port';
import { assembleProducts } from './product-row.mapper';

const salePriceOfVariant = and(eq(prices.variantId, productVariants.id), eq(prices.currency, SALE_CURRENCY));

const parentCategories = alias(categories, 'parent_categories');

// Must stay structurally identical to ProductFlatRow; the projection is untyped, so a drift here
// only surfaces in the mapper.
const flatColumns = {
  productId: products.id,
  productName: products.name,
  productSlug: products.slug,
  productDescription: products.description,
  productStatus: products.status,
  productCreatedAt: products.createdAt,
  categorySlug: categories.slug,
  categoryName: categories.name,
  variantId: productVariants.id,
  variantSku: productVariants.sku,
  variantName: productVariants.name,
  priceId: prices.id,
  priceCurrency: prices.currency,
  priceAmountMinor: prices.amountMinor,
};

// `uq_prices_variant_currency` is what keeps a many-id read from fanning a SKU out into duplicate
// rows; the left join is what keeps an unpriced SKU resolvable. Only the projection is shared below —
// the two reads repeat the joins and the id predicate, so a change to one must be mirrored in the
// other or `POST /cart/items` and `GET /cart` will disagree on whether a SKU exists.
const skuViewColumns = {
  skuId: productVariants.id,
  productName: products.name,
  productStatus: products.status,
  variantArchivedAt: productVariants.archivedAt,
  categoryArchivedAt: categories.archivedAt,
  amountMinor: prices.amountMinor,
  currency: prices.currency,
};

interface SkuViewRow {
  skuId: string;
  productName: string;
  productStatus: ProductStatus;
  variantArchivedAt: Date | null;
  categoryArchivedAt: Date | null;
  amountMinor: number | null;
  currency: string | null;
}

function toSkuView(row: SkuViewRow): SkuView {
  return {
    skuId: row.skuId,
    productName: row.productName,
    unitPriceMinor: row.amountMinor ?? null,
    currency: row.currency ?? SALE_CURRENCY,
    isActive: row.productStatus === 'ACTIVE' && row.variantArchivedAt === null && row.categoryArchivedAt === null,
  };
}

// Escape LIKE/ILIKE wildcards so a user's `q` cannot inject `%`/`_` patterns.
// Backslash is Postgres' default ILIKE escape char (no ESCAPE clause needed).
function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

// A separate keyed read rather than a fourth join: images multiply against variants and prices, and
// every price would then be counted once per image.
async function loadImageAssetIds(db: DrizzleDB | DrizzleTx, productIds: string[]): Promise<Map<string, string[]>> {
  const byProduct = new Map<string, string[]>();
  if (productIds.length === 0) {
    return byProduct;
  }

  const rows = await db
    .select({ productId: productImages.productId, assetId: productImages.assetId })
    .from(productImages)
    .where(inArray(productImages.productId, productIds))
    .orderBy(productImages.position, productImages.id);

  for (const row of rows) {
    const assetIds = byProduct.get(row.productId);
    if (assetIds) {
      assetIds.push(row.assetId);
    } else {
      byProduct.set(row.productId, [row.assetId]);
    }
  }
  return byProduct;
}

@Injectable()
export class DrizzleProductRepository implements ProductRepositoryPort, ProductSearchStatePort {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async findManyActive(criteria: FindManyActiveCriteria): Promise<FindManyActiveResult> {
    const { page, pageSize, categorySlug, q } = criteria;

    // One snapshot for page + count; two-step pagination — LIMIT/OFFSET on products alone
    // (a LIMIT over the flattened join would count join rows), then hydrate that page's ids.
    return this.db.transaction(
      async (tx) => {
        // Live products in live categories only — filtering the inner-joined category here is the
        // authoritative archived-category guard (the write-side check is just the first line).
        const conditions: SQL[] = [eq(products.status, 'ACTIVE'), isNull(categories.archivedAt)];
        if (categorySlug) {
          // Filtered across the join, `categories.slug` leaves the planner with only the average
          // category size, so it scans the whole ordered ACTIVE index; binding the id lets it seek.
          const [category] = await tx
            .select({ id: categories.id })
            .from(categories)
            .where(eq(categories.slug, categorySlug))
            .limit(1);
          if (!category) {
            return { items: [], total: 0 };
          }
          conditions.push(eq(products.categoryId, category.id));
        }
        if (q) {
          conditions.push(ilike(products.name, `%${escapeLike(q)}%`));
        }
        const where = and(...conditions);

        const idRows = await tx
          .select({ id: products.id })
          .from(products)
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .where(where)
          .orderBy(desc(products.createdAt), desc(products.id))
          .limit(pageSize)
          .offset((page - 1) * pageSize);
        const ids = idRows.map((row) => row.id);

        const totalRows = await tx
          .select({ value: count() })
          .from(products)
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .where(where);
        const total = totalRows[0]?.value ?? 0;

        const byId = await this.hydrateActive(tx, ids);
        const items = ids.map((id) => byId.get(id)).filter((product): product is Product => product !== undefined);

        return { items, total };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  async findByIds(ids: string[]): Promise<ProductSearchState[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.readSearchStates((tx) =>
      tx
        .select({ id: products.id, version: products.searchVersion })
        .from(products)
        .where(inArray(products.id, ids))
        .orderBy(asc(products.id)),
    );
  }

  async findAfter(afterId: string | null, limit: number): Promise<ProductSearchState[]> {
    return this.readSearchStates((tx) =>
      tx
        .select({ id: products.id, version: products.searchVersion })
        .from(products)
        .where(afterId ? gt(products.id, afterId) : undefined)
        .orderBy(asc(products.id))
        .limit(limit),
    );
  }

  async bumpCategoryProducts(categoryId: string, afterId: string | null, limit: number): Promise<string[]> {
    // Locked in id order, so two fan-outs of one category queue up instead of deadlocking; a product
    // write locks a single product and cannot close a cycle. No key update: the bump changes no key,
    // and a stronger lock would also stall image and SKU inserts on the page.
    const page = this.db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.categoryId, categoryId), afterId ? gt(products.id, afterId) : undefined))
      .orderBy(asc(products.id))
      .limit(limit)
      .for('no key update');
    const rows = await this.db
      .update(products)
      .set({ searchVersion: sql`${products.searchVersion} + 1` })
      .where(inArray(products.id, page))
      .returning({ id: products.id });
    // RETURNING follows no order, and the caller resumes after the last id. Decimal ids differ in
    // length, so a plain string sort could put the wrong one last.
    return rows.map((row) => row.id).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  }

  private readSearchStates(
    selectVersions: (tx: DrizzleTx) => Promise<{ id: string; version: number }[]>,
  ): Promise<ProductSearchState[]> {
    return this.db.transaction(
      async (tx) => {
        const versions = await selectVersions(tx);
        const byId = await this.hydrateActive(
          tx,
          versions.map((row) => row.id),
        );
        return versions.map((row) => ({ id: row.id, version: row.version, product: byId.get(row.id) ?? null }));
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  // Re-applies the public filter, so an id outside it is simply absent from the map.
  private async hydrateActive(tx: DrizzleTx, ids: string[]): Promise<Map<string, Product>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await tx
      .select(flatColumns)
      .from(products)
      .innerJoin(categories, eq(products.categoryId, categories.id))
      // Archived variants are excluded in the JOIN, not the WHERE, so the product still lists.
      .leftJoin(productVariants, and(eq(productVariants.productId, products.id), isNull(productVariants.archivedAt)))
      .leftJoin(prices, salePriceOfVariant)
      .where(and(inArray(products.id, ids), eq(products.status, 'ACTIVE'), isNull(categories.archivedAt)))
      .orderBy(asc(products.id), productVariants.createdAt, productVariants.id);

    const images = await loadImageAssetIds(tx, ids);
    return new Map(assembleProducts(rows, images).map((product) => [product.id, product]));
  }

  async findActiveByIdOrSlug(idOrSlug: string): Promise<Product | null> {
    // Probe the bigint `id` column only for a canonical id: anything else would fail the cast. A
    // digit-only slug can also look like one, hence the slug match alongside it.
    const byId = isRoutableId(idOrSlug);
    const rows = await this.db
      .select(flatColumns)
      .from(products)
      .innerJoin(categories, eq(products.categoryId, categories.id))
      .leftJoin(productVariants, and(eq(productVariants.productId, products.id), isNull(productVariants.archivedAt)))
      .leftJoin(prices, salePriceOfVariant)
      .where(
        and(
          eq(products.status, 'ACTIVE'),
          isNull(categories.archivedAt),
          byId ? or(eq(products.id, idOrSlug), eq(products.slug, idOrSlug)) : eq(products.slug, idOrSlug),
        ),
      )
      // Id-precedence: when the input is an id and one product's slug equals another's
      // id, the exact id match sorts first so assembleProducts()[0] is the id winner.
      .orderBy(
        ...(byId ? [sql`case when ${products.id} = ${idOrSlug} then 0 else 1 end`] : []),
        productVariants.createdAt,
        productVariants.id,
      );

    // Which product won is only known after assembly (id-precedence above), and the images query
    // needs that id — so assemble twice rather than fetch images for every candidate.
    const product = assembleProducts(rows)[0];
    if (!product) {
      return null;
    }
    return assembleProducts(rows, await loadImageAssetIds(this.db, [product.id]))[0] ?? null;
  }

  async findActiveCategories(): Promise<CategoryView[]> {
    return this.db
      .select({ id: categories.id, name: categories.name, slug: categories.slug, parentId: parentCategories.id })
      .from(categories)
      .leftJoin(
        parentCategories,
        and(eq(parentCategories.id, categories.parentId), isNull(parentCategories.archivedAt)),
      )
      .where(isNull(categories.archivedAt))
      .orderBy(asc(categories.name), asc(categories.id));
  }

  // Neither this read nor `findManySkuViews` filters on what is on sale: a SKU whose product was
  // archived after it was added still resolves, flagged isActive=false — the cart shows it, Order
  // re-validates at checkout.
  async findSkuView(skuId: string): Promise<SkuView | null> {
    const [row] = await this.db
      .select(skuViewColumns)
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .innerJoin(categories, eq(products.categoryId, categories.id))
      .leftJoin(prices, salePriceOfVariant)
      .where(eq(productVariants.id, skuId))
      .limit(1);

    return row ? toSkuView(row) : null;
  }

  async findManySkuViews(skuIds: string[]): Promise<SkuView[]> {
    // An empty cart must not cost a round-trip; drizzle would otherwise emit a valid `WHERE false`.
    if (skuIds.length === 0) {
      return [];
    }

    const rows = await this.db
      .select(skuViewColumns)
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .innerJoin(categories, eq(products.categoryId, categories.id))
      .leftJoin(prices, salePriceOfVariant)
      .where(inArray(productVariants.id, skuIds));

    return rows.map(toSkuView);
  }
}

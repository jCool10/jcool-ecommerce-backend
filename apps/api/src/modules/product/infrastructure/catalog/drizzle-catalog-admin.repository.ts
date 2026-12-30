import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, inArray, lt, max, ne, sql, type SQL } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB, type DrizzleTx } from '@shared/infrastructure/database';
import { ID_GENERATOR, type IdGeneratorPort, mintOne } from '@shared/identity/id-generator.port';
import { OUTBOX_WRITER, type OutboxWriterPort } from '@jcool/messaging/outbox-port';
import { Money } from '@jcool/kernel';
import { MEDIA_FACADE, type MediaFacade } from '@modules/media/application/public/media-facade.port';
import { categories, prices, productImages, productVariants, products } from './schema/catalog.schema';
import type { AdminProduct, Category, Price, ProductImage, Sku } from '../../domain/catalog/entities';
import { toCategoryRenamedRecord, toProductChangedRecord } from '../../application/catalog/catalog-outbox.mapper';
import type {
  AdminProductPage,
  ArchiveCategoryResult,
  AttachImageData,
  CatalogAdminRepositoryPort,
  CreateCategoryData,
  CreateProductData,
  CreateSkuData,
  ListAdminProductsCriteria,
  SetPriceData,
  UpdateCategoryData,
  UpdateProductData,
  UpdateSkuData,
} from '../../application/catalog/ports';
import { assertNoCycle, lockCategory, lockCategoryTree, lockLiveCategory } from './category-tree';

// Catch the unique-constraint hit (the only race-safe check) rather than pre-SELECT;
// drizzle wraps the driver error, so the pg `code` lives down the `.cause` chain.
const PG_UNIQUE_VIOLATION = '23505';
function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current != null && depth < 5; depth++) {
    if (
      typeof current === 'object' &&
      'code' in current &&
      (current as { code?: unknown }).code === PG_UNIQUE_VIOLATION
    ) {
      return true;
    }
    current = typeof current === 'object' && 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

@Injectable()
export class DrizzleCatalogAdminRepository implements CatalogAdminRepositoryPort {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Inject(MEDIA_FACADE) private readonly mediaFacade: MediaFacade,
    @Inject(OUTBOX_WRITER) private readonly outboxWriter: OutboxWriterPort,
    @Inject(ID_GENERATOR) private readonly idGenerator: IdGeneratorPort,
  ) {}

  // Minted before a transaction opens, so no lock is held across the call.
  private mintId(): Promise<string> {
    return mintOne(this.idGenerator);
  }

  private async guardUnique<T>(op: () => Promise<T>, conflictMessage: string): Promise<T> {
    try {
      return await op();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(conflictMessage);
      }
      throw error;
    }
  }

  async findCategoryById(id: string): Promise<Category | null> {
    const [row] = await this.db.select().from(categories).where(eq(categories.id, id)).limit(1);
    return row ? toCategory(row) : null;
  }

  async createCategory(data: CreateCategoryData): Promise<Category> {
    const id = await this.mintId();
    const parentId = data.parentId ?? null;
    return this.db.transaction(async (tx) => {
      if (parentId !== null) {
        await lockLiveCategory(tx, parentId);
      }
      const [row] = await this.guardUnique(
        () => tx.insert(categories).values({ id, name: data.name, slug: data.slug, parentId }).returning(),
        'Category slug already exists',
      );
      return toCategory(row);
    });
  }

  async updateCategory(id: string, data: UpdateCategoryData): Promise<Category | null> {
    const patch: Partial<typeof categories.$inferInsert> = {};
    if (data.name !== undefined) patch.name = data.name;
    if (data.slug !== undefined) patch.slug = data.slug;
    if (data.parentId !== undefined) patch.parentId = data.parentId;
    if (Object.keys(patch).length === 0) {
      return this.findCategoryById(id);
    }
    const movedUnder = patch.parentId ?? null;
    return this.db.transaction(async (tx) => {
      if (movedUnder !== null) {
        await lockCategoryTree(tx);
      }
      const [before] = await tx
        .select({ name: categories.name, slug: categories.slug })
        .from(categories)
        .where(eq(categories.id, id))
        .for('update');
      if (!before) {
        return null;
      }
      if (movedUnder !== null) {
        await lockLiveCategory(tx, movedUnder);
        await assertNoCycle(tx, id, movedUnder);
      }
      const [row] = await this.guardUnique(
        () => tx.update(categories).set(patch).where(eq(categories.id, id)).returning(),
        'Category slug already exists',
      );
      if (row.name !== before.name || row.slug !== before.slug) {
        await this.outboxWriter.append(tx, toCategoryRenamedRecord(id));
      }
      return toCategory(row);
    });
  }

  async archiveCategoryIfEmpty(id: string): Promise<ArchiveCategoryResult> {
    return this.db.transaction(async (tx) => {
      // The lock is the guard: it conflicts with the FOR SHARE every product write takes on its
      // category, so a product cannot commit between the count below and the archive.
      const [locked] = await tx
        .select({ id: categories.id })
        .from(categories)
        .where(eq(categories.id, id))
        .for('update');
      if (!locked) {
        return { category: null, blocked: false };
      }

      const [counted] = await tx
        .select({ value: count() })
        .from(products)
        .where(and(eq(products.categoryId, id), ne(products.status, 'ARCHIVED')));
      if ((counted?.value ?? 0) > 0) {
        return { category: null, blocked: true };
      }

      // COALESCE keeps the first timestamp → re-archiving is idempotent.
      const [row] = await tx
        .update(categories)
        .set({ archivedAt: sql`coalesce(${categories.archivedAt}, now())` })
        .where(eq(categories.id, id))
        .returning();
      return { category: row ? toCategory(row) : null, blocked: false };
    });
  }

  async unarchiveCategory(id: string): Promise<Category | null> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.update(categories).set({ archivedAt: null }).where(eq(categories.id, id)).returning();
      if (!row) {
        return null;
      }
      // Search dropped any product that was still ACTIVE under it; the rename fan-out rewrites them all.
      await this.outboxWriter.append(tx, toCategoryRenamedRecord(id));
      return toCategory(row);
    });
  }

  // Locks the category before the product, as every other write here does. The caller must still
  // match the returned id in its own update, since a move can commit between the two.
  private async lockCategoryToActivate(tx: DrizzleTx, productId: string): Promise<string | null> {
    const [product] = await tx
      .select({ categoryId: products.categoryId })
      .from(products)
      .where(eq(products.id, productId));
    if (!product) {
      return null;
    }
    const category = await lockCategory(tx, product.categoryId);
    if (!category || category.archivedAt !== null) {
      throw new ConflictException('The category of this product is archived; unarchive it or move the product first');
    }
    return product.categoryId;
  }

  // Called before the SKU or price row is touched: a catalog write then locks at most one product,
  // always ahead of its children, so two writes cannot deadlock.
  private markProductChanged(tx: DrizzleTx, productId: string): Promise<string | null> {
    return this.bumpSearchVersion(tx, eq(products.id, productId));
  }

  private markSkuProductChanged(tx: DrizzleTx, skuId: string): Promise<string | null> {
    const parent = tx
      .select({ id: productVariants.productId })
      .from(productVariants)
      .where(eq(productVariants.id, skuId));
    return this.bumpSearchVersion(tx, inArray(products.id, parent));
  }

  private async bumpSearchVersion(tx: DrizzleTx, where: SQL): Promise<string | null> {
    const [row] = await tx
      .update(products)
      .set({ searchVersion: sql`${products.searchVersion} + 1` })
      .where(where)
      .returning({ id: products.id });
    if (!row) {
      return null;
    }
    await this.outboxWriter.append(tx, toProductChangedRecord(row.id));
    return row.id;
  }

  // Ids are minted in time order, so walking them down is newest first and needs no second sort key.
  async listProducts({ status, cursor, pageSize }: ListAdminProductsCriteria): Promise<AdminProductPage> {
    const rows = await this.db
      .select()
      .from(products)
      .where(and(status ? eq(products.status, status) : undefined, cursor ? lt(products.id, cursor) : undefined))
      .orderBy(desc(products.id))
      .limit(pageSize + 1);
    const page = rows.slice(0, pageSize);
    const skus = await this.findSkusByProduct(page.map((row) => row.id));
    return {
      items: page.map((row) => ({ ...toProduct(row), skus: skus.get(row.id) ?? [] })),
      nextCursor: rows.length > pageSize ? page[page.length - 1].id : null,
    };
  }

  private async findSkusByProduct(productIds: string[]): Promise<Map<string, Sku[]>> {
    const byProduct = new Map<string, Sku[]>(productIds.map((id) => [id, []]));
    if (productIds.length > 0) {
      const rows = await this.db
        .select()
        .from(productVariants)
        .where(inArray(productVariants.productId, productIds))
        .orderBy(asc(productVariants.id));
      for (const row of rows) byProduct.get(row.productId)?.push(toSku(row));
    }
    return byProduct;
  }

  async findProductById(id: string): Promise<AdminProduct | null> {
    const [row] = await this.db.select().from(products).where(eq(products.id, id)).limit(1);
    return row ? toProduct(row) : null;
  }

  async createProduct(data: CreateProductData): Promise<AdminProduct> {
    const id = await this.mintId();
    return this.db.transaction(async (tx) => {
      await lockLiveCategory(tx, data.categoryId);
      const [row] = await this.guardUnique(
        () =>
          tx
            .insert(products)
            .values({
              id,
              name: data.name,
              slug: data.slug,
              description: data.description ?? null,
              status: data.status ?? 'DRAFT',
              categoryId: data.categoryId,
            })
            .returning(),
        'Product slug already exists',
      );
      await this.outboxWriter.append(tx, toProductChangedRecord(row.id));
      return toProduct(row);
    });
  }

  async updateProduct(id: string, data: UpdateProductData): Promise<AdminProduct | null> {
    const patch: Partial<typeof products.$inferInsert> = {};
    if (data.name !== undefined) patch.name = data.name;
    if (data.slug !== undefined) patch.slug = data.slug;
    if (data.description !== undefined) patch.description = data.description;
    if (data.status !== undefined) patch.status = data.status;
    if (data.categoryId !== undefined) patch.categoryId = data.categoryId;
    if (Object.keys(patch).length === 0) {
      return this.findProductById(id);
    }
    const movedTo = patch.categoryId;
    return this.db.transaction(async (tx) => {
      let activatedUnder: string | null = null;
      if (movedTo !== undefined) {
        await lockLiveCategory(tx, movedTo);
      } else if (patch.status === 'ACTIVE') {
        activatedUnder = await this.lockCategoryToActivate(tx, id);
        if (activatedUnder === null) {
          return null;
        }
      }
      const [row] = await this.guardUnique(
        () =>
          tx
            .update(products)
            .set({ ...patch, searchVersion: sql`${products.searchVersion} + 1` })
            .where(and(eq(products.id, id), activatedUnder ? eq(products.categoryId, activatedUnder) : undefined))
            .returning(),
        'Product slug already exists',
      );
      if (!row) {
        if (activatedUnder !== null) {
          throw new ConflictException('The product moved to another category meanwhile; send the request again');
        }
        return null;
      }
      await this.outboxWriter.append(tx, toProductChangedRecord(row.id));
      return toProduct(row);
    });
  }

  async archiveProduct(id: string): Promise<AdminProduct | null> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(products)
        .set({ status: 'ARCHIVED', searchVersion: sql`${products.searchVersion} + 1` })
        .where(eq(products.id, id))
        .returning();
      if (!row) {
        return null;
      }
      await this.outboxWriter.append(tx, toProductChangedRecord(row.id));
      return toProduct(row);
    });
  }

  async findSkuById(id: string): Promise<Sku | null> {
    const [row] = await this.db.select().from(productVariants).where(eq(productVariants.id, id)).limit(1);
    return row ? toSku(row) : null;
  }

  async createSku(productId: string, data: CreateSkuData): Promise<Sku> {
    const id = await this.mintId();
    return this.db.transaction(async (tx) => {
      await this.markProductChanged(tx, productId);
      const [row] = await this.guardUnique(
        () => tx.insert(productVariants).values({ id, sku: data.sku, name: data.name, productId }).returning(),
        'SKU code already exists',
      );
      return toSku(row);
    });
  }

  async updateSku(id: string, data: UpdateSkuData): Promise<Sku | null> {
    const patch: Partial<typeof productVariants.$inferInsert> = {};
    if (data.sku !== undefined) patch.sku = data.sku;
    if (data.name !== undefined) patch.name = data.name;
    if (Object.keys(patch).length === 0) {
      return this.findSkuById(id);
    }
    return this.db.transaction(async (tx) => {
      if (!(await this.markSkuProductChanged(tx, id))) {
        return null;
      }
      const [row] = await this.guardUnique(
        () => tx.update(productVariants).set(patch).where(eq(productVariants.id, id)).returning(),
        'SKU code already exists',
      );
      return toSku(row);
    });
  }

  archiveSku(id: string): Promise<Sku | null> {
    return this.setSkuArchivedAt(id, sql`coalesce(${productVariants.archivedAt}, now())`);
  }

  unarchiveSku(id: string): Promise<Sku | null> {
    return this.setSkuArchivedAt(id, null);
  }

  private setSkuArchivedAt(id: string, archivedAt: SQL | null): Promise<Sku | null> {
    return this.db.transaction(async (tx) => {
      if (!(await this.markSkuProductChanged(tx, id))) {
        return null;
      }
      const [row] = await tx.update(productVariants).set({ archivedAt }).where(eq(productVariants.id, id)).returning();
      return toSku(row);
    });
  }

  listImages(productId: string): Promise<ProductImage[]> {
    return this.readImages(this.db, productId);
  }

  // The link row and Media's claim on the asset commit together. Lock order is fixed across all three
  // image operations — `product_images` before `media_assets` — so two concurrent edits of the same
  // asset cannot deadlock on each other's locks.
  async attachImage(productId: string, data: AttachImageData): Promise<ProductImage> {
    const id = await this.mintId();
    return this.db.transaction(async (tx) => {
      const position = data.position ?? (await this.nextPosition(tx, productId));
      const [row] = await this.guardUnique(
        () =>
          tx
            .insert(productImages)
            .values({ id, productId, assetId: data.assetId, position, alt: data.alt ?? null })
            .returning(),
        'Image already attached to this product',
      );
      await this.mediaFacade.attach(tx, data.assetId);
      return toProductImage(row);
    });
  }

  async detachImage(productId: string, imageId: string): Promise<ProductImage | null> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .delete(productImages)
        .where(and(eq(productImages.id, imageId), eq(productImages.productId, productId)))
        .returning();
      if (!row) {
        return null;
      }
      await this.mediaFacade.detach(tx, row.assetId);
      return toProductImage(row);
    });
  }

  async reorderImages(productId: string, imageIds: string[]): Promise<ProductImage[] | null> {
    return this.db.transaction(async (tx) => {
      // Locked before the check so two reorders, or a reorder and a detach, cannot interleave and
      // half-apply each other's order. It does not block a concurrent *insert* — no gap lock — but
      // that costs at most a duplicate position, which `ORDER BY position, id` breaks deterministically.
      const current = await tx
        .select({ id: productImages.id })
        .from(productImages)
        .where(eq(productImages.productId, productId))
        .for('update');

      const known = new Set(current.map((row) => row.id));
      const requested = new Set(imageIds);
      if (requested.size !== imageIds.length || known.size !== requested.size) {
        return null;
      }
      for (const id of requested) {
        if (!known.has(id)) {
          return null;
        }
      }

      for (const [index, id] of imageIds.entries()) {
        await tx.update(productImages).set({ position: index }).where(eq(productImages.id, id));
      }
      return this.readImages(tx, productId);
    });
  }

  private async readImages(db: DrizzleDB | DrizzleTx, productId: string): Promise<ProductImage[]> {
    const rows = await db
      .select()
      .from(productImages)
      .where(eq(productImages.productId, productId))
      .orderBy(asc(productImages.position), asc(productImages.id));
    return rows.map(toProductImage);
  }

  // Gaps are fine — only the relative order of positions is meaningful.
  private async nextPosition(tx: DrizzleTx, productId: string): Promise<number> {
    const [row] = await tx
      .select({ value: max(productImages.position) })
      .from(productImages)
      .where(eq(productImages.productId, productId));
    return (row?.value ?? -1) + 1;
  }

  async setPrice(variantId: string, data: SetPriceData): Promise<Price> {
    // Re-check the Money invariant at the write boundary so a malformed price can never persist and
    // later 500 the read path, which parses the same row back through Money.
    const money = Money.of(data.amountMinor, data.currency);
    const id = await this.mintId();
    return this.db.transaction(async (tx) => {
      await this.markSkuProductChanged(tx, variantId);
      const [row] = await tx
        .insert(prices)
        .values({ id, variantId, currency: money.currency, amountMinor: money.amountMinor })
        // $onUpdate doesn't fire on a conflict SET — bump updated_at by hand.
        .onConflictDoUpdate({
          target: [prices.variantId, prices.currency],
          set: { amountMinor: money.amountMinor, updatedAt: new Date() },
        })
        .returning();
      return { variantId: row.variantId, currency: row.currency, amountMinor: row.amountMinor };
    });
  }
}

function toCategory(row: typeof categories.$inferSelect): Category {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    parentId: row.parentId,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
  };
}

function toProduct(row: typeof products.$inferSelect): AdminProduct {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    status: row.status,
    categoryId: row.categoryId,
    createdAt: row.createdAt,
  };
}

function toProductImage(row: typeof productImages.$inferSelect): ProductImage {
  return {
    id: row.id,
    productId: row.productId,
    assetId: row.assetId,
    position: row.position,
    alt: row.alt,
    createdAt: row.createdAt,
  };
}

function toSku(row: typeof productVariants.$inferSelect): Sku {
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    productId: row.productId,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
  };
}

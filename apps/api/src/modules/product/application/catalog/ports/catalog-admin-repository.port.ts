import type {
  AdminProduct,
  AdminProductWithSkus,
  Category,
  Price,
  ProductImage,
  ProductStatus,
  Sku,
} from '../../../domain/catalog/entities';

// The service owns 404/409 decisions, the adapter owns the atomic mutation (23505 → 409).
export const CATALOG_ADMIN_REPOSITORY = Symbol('CATALOG_ADMIN_REPOSITORY');

export interface CreateCategoryData {
  name: string;
  slug: string;
  parentId?: string | null;
}
export interface UpdateCategoryData {
  name?: string;
  slug?: string;
  parentId?: string | null;
}

export interface CreateProductData {
  name: string;
  slug: string;
  description?: string | null;
  status?: ProductStatus;
  categoryId: string;
}
export interface UpdateProductData {
  name?: string;
  slug?: string;
  description?: string | null;
  status?: ProductStatus;
  categoryId?: string;
}

export interface CreateSkuData {
  sku: string;
  name: string;
}
export interface UpdateSkuData {
  sku?: string;
  name?: string;
}

export interface SetPriceData {
  currency: string;
  amountMinor: number;
}

export interface AttachImageData {
  assetId: string;
  position?: number;
  alt?: string | null;
}

export interface ArchiveCategoryResult {
  /** Null when the id is unknown or the archive was blocked. */
  category: Category | null;
  /** A non-archived (DRAFT or ACTIVE) product still references the category, so nothing was archived. */
  blocked: boolean;
}

export interface ListAdminProductsCriteria {
  pageSize: number;
  status?: ProductStatus;
  /** The previous page's `nextCursor`. */
  cursor?: string;
}

export interface AdminProductPage {
  items: AdminProductWithSkus[];
  /** Null on the last page. */
  nextCursor: string | null;
}

export interface CatalogAdminRepositoryPort {
  findCategoryById(id: string): Promise<Category | null>;
  /** 404 when the parent is unknown or archived. */
  createCategory(data: CreateCategoryData): Promise<Category>;
  /**
   * Empty patch = no-op fetch. 404 when the parent is unknown or archived, 409 when it is the
   * category itself or one of its descendants.
   */
  updateCategory(id: string, data: UpdateCategoryData): Promise<Category | null>;
  /**
   * Checks for live products and archives in one transaction, holding a lock on the category row
   * that conflicts with the one every product write takes on the category it names — a guard split
   * across two statements would let a product commit under a category being archived. Idempotent
   * soft-delete: keeps the first archivedAt.
   */
  archiveCategoryIfEmpty(id: string): Promise<ArchiveCategoryResult>;
  /** Idempotent: a category that is not archived is returned as it is. */
  unarchiveCategory(id: string): Promise<Category | null>;

  /** Newest first, whatever the status. */
  listProducts(criteria: ListAdminProductsCriteria): Promise<AdminProductPage>;
  findProductById(id: string): Promise<AdminProduct | null>;
  createProduct(data: CreateProductData): Promise<AdminProduct>;
  /** 409 when it would activate a product whose category is archived. */
  updateProduct(id: string, data: UpdateProductData): Promise<AdminProduct | null>;
  archiveProduct(id: string): Promise<AdminProduct | null>;

  findSkuById(id: string): Promise<Sku | null>;
  createSku(productId: string, data: CreateSkuData): Promise<Sku>;
  updateSku(id: string, data: UpdateSkuData): Promise<Sku | null>;
  archiveSku(id: string): Promise<Sku | null>;
  /** Idempotent, like the category's. */
  unarchiveSku(id: string): Promise<Sku | null>;

  /**
   * Image rows in display order. No `tx` parameter anywhere here: the adapter opens its own
   * transaction and claims the asset from Media inside it, so the link row and the asset's status
   * commit together or not at all.
   */
  listImages(productId: string): Promise<ProductImage[]>;
  /** Also claims the asset in Media. Duplicate (product, asset) → 409. */
  attachImage(productId: string, data: AttachImageData): Promise<ProductImage>;
  /** Also releases the asset back to Media; null if no such image on that product. */
  detachImage(productId: string, imageId: string): Promise<ProductImage | null>;
  /** Null when `imageIds` is not exactly the product's set. */
  reorderImages(productId: string, imageIds: string[]): Promise<ProductImage[] | null>;

  /** Upsert keyed by (variant, currency). */
  setPrice(variantId: string, data: SetPriceData): Promise<Price>;
}

import type { Product } from '../../../domain/catalog/entities';
import type { SkuView } from '../../public/product-sku-query.port';

// Read-side port — application must not import drizzle-orm/schema.
export const PRODUCT_REPOSITORY = Symbol('PRODUCT_REPOSITORY');

export interface FindManyActiveCriteria {
  page: number;
  pageSize: number;
  categorySlug?: string;
  q?: string;
}

export interface FindManyActiveResult {
  items: Product[];
  total: number;
}

export interface CategoryView {
  id: string;
  name: string;
  slug: string;
  /** Null at the top level and under an archived parent, so it always names a category in the list. */
  parentId: string | null;
}

export interface ProductRepositoryPort {
  findManyActive(criteria: FindManyActiveCriteria): Promise<FindManyActiveResult>;

  findActiveByIdOrSlug(idOrSlug: string): Promise<Product | null>;

  /** Every category that is not archived, by name. */
  findActiveCategories(): Promise<CategoryView[]>;

  /**
   * Returns the variant regardless of product status, so a consumer (Cart) can still show an item
   * whose product was archived after it was added; `isActive` is false once the product, the variant
   * or the category is off sale.
   */
  findSkuView(skuId: string): Promise<SkuView | null>;

  /** An id with no variant is absent from the result. */
  findManySkuViews(skuIds: string[]): Promise<SkuView[]>;
}

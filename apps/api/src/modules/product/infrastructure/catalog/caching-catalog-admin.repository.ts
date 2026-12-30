import { Injectable } from '@nestjs/common';
import { GenerationTracker } from '@shared/cache';
import type { AdminProduct, Category, Price, ProductImage, Sku } from '../../domain/catalog/entities';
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
import { CATALOG_CACHE_VERSION_KEY } from './catalog-cache.keys';
import { DrizzleCatalogAdminRepository } from './drizzle-catalog-admin.repository';

/**
 * Invalidation lives here rather than in `CatalogAdminService` so the application layer keeps no
 * cache knowledge, and the generation changes after the adapter's transaction has committed — a
 * change for a write that then rolled back only costs a needless miss, but one before commit could
 * refill the cache from the pre-commit state and stay stale until the TTL.
 */
@Injectable()
export class CachingCatalogAdminRepository implements CatalogAdminRepositoryPort {
  constructor(
    private readonly source: DrizzleCatalogAdminRepository,
    private readonly generations: GenerationTracker,
  ) {}

  findCategoryById(id: string): Promise<Category | null> {
    return this.source.findCategoryById(id);
  }

  createCategory(data: CreateCategoryData): Promise<Category> {
    return this.invalidatingWrite(() => this.source.createCategory(data));
  }

  updateCategory(id: string, data: UpdateCategoryData): Promise<Category | null> {
    return this.invalidatingWrite(() => this.source.updateCategory(id, data), hasPatch(data));
  }

  // A blocked or unknown archive wrote nothing, so the cached generation is still accurate.
  async archiveCategoryIfEmpty(id: string): Promise<ArchiveCategoryResult> {
    const result = await this.source.archiveCategoryIfEmpty(id);
    if (result.category !== null) {
      await this.generations.renew(CATALOG_CACHE_VERSION_KEY);
    }
    return result;
  }

  unarchiveCategory(id: string): Promise<Category | null> {
    return this.invalidatingWrite(() => this.source.unarchiveCategory(id));
  }

  // Uncached: an admin looks here for what they have just written.
  listProducts(criteria: ListAdminProductsCriteria): Promise<AdminProductPage> {
    return this.source.listProducts(criteria);
  }

  findProductById(id: string): Promise<AdminProduct | null> {
    return this.source.findProductById(id);
  }

  createProduct(data: CreateProductData): Promise<AdminProduct> {
    return this.invalidatingWrite(() => this.source.createProduct(data));
  }

  updateProduct(id: string, data: UpdateProductData): Promise<AdminProduct | null> {
    return this.invalidatingWrite(() => this.source.updateProduct(id, data), hasPatch(data));
  }

  archiveProduct(id: string): Promise<AdminProduct | null> {
    return this.invalidatingWrite(() => this.source.archiveProduct(id));
  }

  findSkuById(id: string): Promise<Sku | null> {
    return this.source.findSkuById(id);
  }

  createSku(productId: string, data: CreateSkuData): Promise<Sku> {
    return this.invalidatingWrite(() => this.source.createSku(productId, data));
  }

  updateSku(id: string, data: UpdateSkuData): Promise<Sku | null> {
    return this.invalidatingWrite(() => this.source.updateSku(id, data), hasPatch(data));
  }

  archiveSku(id: string): Promise<Sku | null> {
    return this.invalidatingWrite(() => this.source.archiveSku(id));
  }

  unarchiveSku(id: string): Promise<Sku | null> {
    return this.invalidatingWrite(() => this.source.unarchiveSku(id));
  }

  listImages(productId: string): Promise<ProductImage[]> {
    return this.source.listImages(productId);
  }

  attachImage(productId: string, data: AttachImageData): Promise<ProductImage> {
    return this.invalidatingWrite(() => this.source.attachImage(productId, data));
  }

  detachImage(productId: string, imageId: string): Promise<ProductImage | null> {
    return this.invalidatingWrite(() => this.source.detachImage(productId, imageId));
  }

  reorderImages(productId: string, imageIds: string[]): Promise<ProductImage[] | null> {
    return this.invalidatingWrite(() => this.source.reorderImages(productId, imageIds));
  }

  setPrice(variantId: string, data: SetPriceData): Promise<Price> {
    return this.invalidatingWrite(() => this.source.setPrice(variantId, data));
  }

  // A null result means the id was unknown and nothing changed, so the cached generation is still
  // accurate — a 404 must not cold-start the whole catalog cache.
  private async invalidatingWrite<T>(write: () => Promise<T>, mutates = true): Promise<T> {
    const result = await write();
    if (mutates && result !== null) {
      await this.generations.renew(CATALOG_CACHE_VERSION_KEY);
    }
    return result;
  }
}

// An update carrying no defined field is degraded to a plain read by the adapter, so the cached
// generation is still accurate. Values, not keys: a DTO instance can own a key holding `undefined`.
function hasPatch(data: object): boolean {
  return Object.values(data).some((value) => value !== undefined);
}

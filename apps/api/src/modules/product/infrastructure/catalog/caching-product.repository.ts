import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GenerationTracker, SwrCacheService, type CacheCodec, type TtlPolicy } from '@shared/cache';
import { METRICS, type MetricsPort } from '@jcool/metrics-port';
import type { Product } from '../../domain/catalog/entities';
import type {
  CategoryView,
  FindManyActiveCriteria,
  FindManyActiveResult,
  ProductRepositoryPort,
} from '../../application/catalog/ports';
import type { SkuView } from '../../application/public/product-sku-query.port';
import {
  CATALOG_CACHE_VERSION_KEY,
  CATEGORY_LIST_READ_KEY,
  categoryListKey,
  productDetailKey,
  productDetailReadKey,
  productListKey,
  productListReadKey,
} from './catalog-cache.keys';
import { DrizzleProductRepository } from './drizzle-product.repository';
import {
  fromCategoryListSnapshot,
  fromProductListSnapshot,
  fromProductSnapshot,
  toProductListSnapshot,
  toProductSnapshot,
} from './product-cache.codec';

// A 404 is never cached: the read-through does not store an absent value, so an unknown-slug flood
// cannot fill Redis with tombstones that evict live products.
const DETAIL_CODEC: CacheCodec<Product | null> = {
  encode: toProductSnapshot,
  decode: fromProductSnapshot,
};

const LIST_CODEC: CacheCodec<FindManyActiveResult> = {
  encode: toProductListSnapshot,
  decode: fromProductListSnapshot,
  weigh: (page) => page.items.length,
  // A made-up `categorySlug` matches nothing, and any number of them can be made up.
  isWorthStoring: (page) => page.total > 0,
};

const CATEGORIES_CODEC: CacheCodec<CategoryView[]> = {
  encode: (categories) => categories,
  decode: fromCategoryListSnapshot,
  weigh: (categories) => Math.max(1, categories.length),
};

const LAST_CACHED_PAGE = 5;

// Redis is shared and never evicts, so what an anonymous reader can make it store has to be bounded:
// free text and deep pages are answered from Postgres.
function isCacheable({ page, q }: FindManyActiveCriteria): boolean {
  return !q && page <= LAST_CACHED_PAGE;
}

/**
 * Postgres stays the source of truth: any cache failure — an unreachable Redis, a snapshot that no
 * longer decodes — falls through to it, so Redis being down costs latency, not availability.
 */
@Injectable()
export class CachingProductRepository implements ProductRepositoryPort {
  private readonly policy: TtlPolicy;

  constructor(
    private readonly source: DrizzleProductRepository,
    private readonly generations: GenerationTracker,
    private readonly swrCacheService: SwrCacheService,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
  ) {
    // Only freshness is catalog's to choose; the stale window, jitter and lock bounds stay process-wide.
    this.policy = {
      ...swrCacheService.defaultPolicy,
      softTtlMs: config.getOrThrow<number>('catalog.cacheTtlSec') * 1000,
    };
  }

  async findManyActive(criteria: FindManyActiveCriteria): Promise<FindManyActiveResult> {
    if (!isCacheable(criteria)) {
      return this.swrCacheService.readThroughShared(productListReadKey(criteria), () =>
        this.source.findManyActive(criteria),
      );
    }

    const version = await this.generations.current(CATALOG_CACHE_VERSION_KEY);
    if (version === null) {
      this.metrics.recordCacheOperation('catalog', 'error');
      return this.swrCacheService.readThroughShared(productListReadKey(criteria), () =>
        this.source.findManyActive(criteria),
      );
    }

    return this.swrCacheService.readThroughSwr(
      productListKey(version, criteria),
      () => this.source.findManyActive(criteria),
      {
        policy: this.policy,
        codec: LIST_CODEC,
        label: 'catalog.product_list',
      },
    );
  }

  async findActiveCategories(): Promise<CategoryView[]> {
    const read = () => this.source.findActiveCategories();
    const version = await this.generations.current(CATALOG_CACHE_VERSION_KEY);
    if (version === null) {
      this.metrics.recordCacheOperation('catalog', 'error');
      return this.swrCacheService.readThroughShared(CATEGORY_LIST_READ_KEY, read);
    }

    return this.swrCacheService.readThroughSwr(categoryListKey(version), read, {
      policy: this.policy,
      codec: CATEGORIES_CODEC,
      label: 'catalog.category_list',
    });
  }

  async findActiveByIdOrSlug(idOrSlug: string): Promise<Product | null> {
    const version = await this.generations.current(CATALOG_CACHE_VERSION_KEY);
    if (version === null) {
      this.metrics.recordCacheOperation('catalog', 'error');
      return this.swrCacheService.readThroughShared(productDetailReadKey(idOrSlug), () =>
        this.source.findActiveByIdOrSlug(idOrSlug),
      );
    }

    return this.swrCacheService.readThroughSwr(
      productDetailKey(version, idOrSlug),
      () => this.source.findActiveByIdOrSlug(idOrSlug),
      { policy: this.policy, codec: DETAIL_CODEC, label: 'catalog.product_detail' },
    );
  }

  // Deliberately uncached: Cart prices a line off these reads and Order snapshots the price it
  // charges from them, where a stale price or isActive is a wrong order, not a slow one.
  findSkuView(skuId: string): Promise<SkuView | null> {
    return this.source.findSkuView(skuId);
  }

  findManySkuViews(skuIds: string[]): Promise<SkuView[]> {
    return this.source.findManySkuViews(skuIds);
  }
}

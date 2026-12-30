import { createHash } from 'node:crypto';
import {
  LocalCacheFactory,
  SwrCacheService,
  type CacheService,
  type GenerationTracker,
  type SingleFlightLock,
} from '@shared/cache';
import { Money } from '@jcool/kernel';
import type { MetricsPort } from '@jcool/metrics-port';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Product } from '../../domain/catalog/entities';
import { CachingProductRepository } from './caching-product.repository';
import type { DrizzleProductRepository } from './drizzle-product.repository';
import { toProductSnapshot } from './product-cache.codec';

const CONFIG: Record<string, number | boolean> = {
  'cache.l1Enabled': false,
  'cache.l1MaxEntries': 10,
  // Different from the shared default below, so the catalog override is observable.
  'catalog.cacheTtlSec': 60,
  'cache.softTtlMs': 999_000,
  'cache.staleWindowMs': 30_000,
  'cache.jitterMs': 0,
  'cache.leaseMs': 5_000,
  'cache.waitMs': 0,
};

const HARD_TTL_MS = 90_000;

// Rebuilt here rather than imported from `catalog-cache.keys`: asserting against the helper the
// code under test calls would hold for any implementation of it. `lookup` is what the key generator
// should already have normalised (uuids folded to lower case).
function detailKey(version: string, lookup: string): string {
  return `catalog:v4:${version}:product:${createHash('sha256').update(lookup).digest('hex').slice(0, 32)}`;
}

function buildProduct(slug = 'headphones'): Product {
  return new Product(
    'p-1',
    'Headphones',
    slug,
    null,
    'ACTIVE',
    { slug: 'audio', name: 'Audio' },
    [{ id: 'v-1', sku: 'WH-001', name: 'Black', prices: [Money.of(199_000, 'VND')] }],
    new Date('2026-08-12T09:41:00.000Z'),
  );
}

function fresh(data: unknown) {
  return { status: 'hit' as const, value: { data, freshUntil: Date.now() + 60_000 } };
}

function build() {
  const source = {
    findManyActive: vi.fn(),
    findActiveByIdOrSlug: vi.fn(),
    findActiveCategories: vi.fn(),
    findSkuView: vi.fn(),
    findManySkuViews: vi.fn(),
  };
  const cache = {
    read: vi.fn().mockResolvedValue({ status: 'miss' }),
    writeMs: vi.fn().mockResolvedValue(true),
  };
  const generations = { current: vi.fn().mockResolvedValue('g1') };
  // Uncontended: the lock has its own unit tests, and every case here is one caller.
  const lock = {
    acquire: vi.fn().mockResolvedValue({ status: 'acquired', token: 't' }),
    isHeld: vi.fn().mockResolvedValue(false),
    release: vi.fn().mockResolvedValue(undefined),
  };
  const recordCacheOperation = vi.fn<MetricsPort['recordCacheOperation']>();
  const metrics = fakeMetricsPort({ recordCacheOperation });
  const config = fakeConfigService(CONFIG);
  const swr = new SwrCacheService(
    cache as unknown as CacheService,
    lock as unknown as SingleFlightLock,
    metrics,
    config,
    fakePinoLogger(),
    new LocalCacheFactory(config),
  );
  const repo = new CachingProductRepository(
    source as unknown as DrizzleProductRepository,
    generations as unknown as GenerationTracker,
    swr,
    metrics,
    config,
  );
  const writtenKeys = () => cache.writeMs.mock.calls.map((call) => call[0] as string);
  return { repo, source, cache, generations, recordCacheOperation, writtenKeys };
}

describe('CachingProductRepository', () => {
  let ctx: ReturnType<typeof build>;

  beforeEach(() => {
    ctx = build();
  });

  it('reads through a cold key and stores the snapshot under the catalog TTL', async () => {
    const product = buildProduct();
    ctx.source.findActiveByIdOrSlug.mockResolvedValue(product);

    const result = await ctx.repo.findActiveByIdOrSlug('headphones');

    expect(result).toBe(product);
    expect(ctx.recordCacheOperation).toHaveBeenCalledWith('catalog', 'miss');
    expect(ctx.cache.writeMs).toHaveBeenCalledWith(
      detailKey('g1', 'headphones'),
      expect.objectContaining({ data: toProductSnapshot(product) }),
      HARD_TTL_MS,
    );
  });

  it('falls through to the source when the generation is unreachable', async () => {
    const product = buildProduct();
    ctx.generations.current.mockResolvedValue(null);
    ctx.source.findActiveByIdOrSlug.mockResolvedValue(product);

    const result = await ctx.repo.findActiveByIdOrSlug('headphones');

    expect(result).toBe(product);
    expect(ctx.recordCacheOperation).toHaveBeenCalledWith('catalog', 'error');
    // Nothing is read or written under a made-up generation that a recovered Redis would disown.
    expect(ctx.cache.read).not.toHaveBeenCalled();
    expect(ctx.cache.writeMs).not.toHaveBeenCalled();
  });

  it('shares one source read per lookup among concurrent callers while the generation is unreachable', async () => {
    const product = buildProduct();
    const page = { items: [], total: 0 };
    let resolveDetail!: (value: Product) => void;
    let resolveList!: (value: typeof page) => void;
    ctx.generations.current.mockResolvedValue(null);
    ctx.source.findActiveByIdOrSlug.mockReturnValue(new Promise<Product>((resolve) => (resolveDetail = resolve)));
    ctx.source.findManyActive.mockReturnValue(new Promise<typeof page>((resolve) => (resolveList = resolve)));

    const details = Promise.all([1, 2, 3].map(() => ctx.repo.findActiveByIdOrSlug('headphones')));
    const lists = Promise.all([1, 2].map(() => ctx.repo.findManyActive({ page: 1, pageSize: 20 })));
    await vi.waitFor(() => expect(ctx.recordCacheOperation).toHaveBeenCalledTimes(5));
    resolveDetail(product);
    resolveList(page);

    await expect(details).resolves.toEqual([product, product, product]);
    await expect(lists).resolves.toEqual([page, page]);
    expect(ctx.source.findActiveByIdOrSlug).toHaveBeenCalledTimes(1);
    expect(ctx.source.findManyActive).toHaveBeenCalledTimes(1);
    expect(ctx.cache.read).not.toHaveBeenCalled();
  });

  // The dangerous drift is the one that still decodes: a Product with an undefined field.
  it('discards a snapshot missing a field the entity never validates', async () => {
    const product = buildProduct();
    const { category: _dropped, ...withoutCategory } = toProductSnapshot(product);
    ctx.cache.read.mockResolvedValue(fresh(withoutCategory));
    ctx.source.findActiveByIdOrSlug.mockResolvedValue(product);

    const result = await ctx.repo.findActiveByIdOrSlug('headphones');

    expect(result).toBe(product);
    expect(ctx.recordCacheOperation).toHaveBeenCalledWith('catalog', 'miss');
    expect(ctx.cache.writeMs).toHaveBeenCalled();
  });

  // A slug compares as text, where case picks the product, so folding it could serve the wrong one.
  it('keeps slug case distinct', async () => {
    ctx.source.findActiveByIdOrSlug.mockResolvedValue(buildProduct());

    for (const lookup of ['Headphones', 'headphones']) {
      await ctx.repo.findActiveByIdOrSlug(lookup);
    }

    expect(ctx.writtenKeys()).toEqual([detailKey('g1', 'Headphones'), detailKey('g1', 'headphones')]);
  });

  // The segment comes straight off the URL, and the single-flight lock appends `:lock` to whatever
  // key it is given, so an unhashed one would let a caller name another entry's lock.
  it('keeps the detail key bounded and free of the raw path segment', async () => {
    ctx.source.findActiveByIdOrSlug.mockResolvedValue(buildProduct());
    const hostile = `${'x'.repeat(4_000)}:lock`;

    await ctx.repo.findActiveByIdOrSlug(hostile);

    const [key] = ctx.writtenKeys();
    expect(key).not.toContain(':lock');
    expect(key).toBe(detailKey('g1', hostile));
    expect(key.length).toBeLessThan(80);
  });

  // A field missing from the fingerprint would let a filtered page answer for an unfiltered one.
  it('keys each list criteria combination separately', async () => {
    const criteria = { page: 1, pageSize: 20 };
    ctx.source.findManyActive.mockResolvedValue({ items: [], total: 1 });

    await ctx.repo.findManyActive(criteria);
    await ctx.repo.findManyActive({ ...criteria, pageSize: 10 });
    await ctx.repo.findManyActive({ ...criteria, categorySlug: 'audio' });
    await ctx.repo.findManyActive({ ...criteria, page: 2 });

    expect(new Set(ctx.writtenKeys()).size).toBe(4);
  });

  // What the caller types freely would otherwise decide how many entries a Redis that never evicts holds.
  it('stores no page for free text, past the first few, or of a category with nothing in it', async () => {
    const criteria = { page: 1, pageSize: 20 };
    const found = { items: [buildProduct()], total: 200 };
    ctx.source.findManyActive.mockImplementation(({ categorySlug }: { categorySlug?: string }) =>
      Promise.resolve(categorySlug === 'made-up' ? { items: [], total: 0 } : found),
    );

    await expect(ctx.repo.findManyActive({ ...criteria, q: 'phone' })).resolves.toBe(found);
    await expect(ctx.repo.findManyActive({ ...criteria, page: 6 })).resolves.toBe(found);
    await expect(ctx.repo.findManyActive({ ...criteria, categorySlug: 'made-up' })).resolves.toEqual({
      items: [],
      total: 0,
    });
    expect(ctx.writtenKeys()).toEqual([]);

    await ctx.repo.findManyActive({ ...criteria, page: 5 });
    expect(ctx.writtenKeys()).toHaveLength(1);
  });

  it('caches the category list and refills one that no longer decodes', async () => {
    const categories = [
      { id: 'c-1', name: 'Audio', slug: 'audio', parentId: null },
      { id: 'c-2', name: 'Headphones', slug: 'headphones', parentId: 'c-1' },
    ];
    ctx.source.findActiveCategories.mockResolvedValue(categories);

    await expect(ctx.repo.findActiveCategories()).resolves.toEqual(categories);
    expect(ctx.writtenKeys()).toEqual(['catalog:v4:g1:categories']);

    ctx.cache.read.mockResolvedValue(fresh(categories));
    await expect(ctx.repo.findActiveCategories()).resolves.toEqual(categories);
    expect(ctx.source.findActiveCategories).toHaveBeenCalledTimes(1);

    ctx.cache.read.mockResolvedValue(fresh([{ id: 'c-1', name: 'Audio' }]));
    await expect(ctx.repo.findActiveCategories()).resolves.toEqual(categories);
    expect(ctx.source.findActiveCategories).toHaveBeenCalledTimes(2);
  });

  // Cart prices a line off these reads and Order snapshots the price it charges from them.
  it('reads SKU views from the source, never from the cache', async () => {
    const view = { skuId: 'v-1', productName: 'Headphones', unitPriceMinor: 199_000, currency: 'VND', isActive: true };
    ctx.source.findSkuView.mockResolvedValue(view);
    ctx.source.findManySkuViews.mockResolvedValue([view]);

    await expect(ctx.repo.findSkuView('v-1')).resolves.toBe(view);
    await expect(ctx.repo.findManySkuViews(['v-1'])).resolves.toEqual([view]);

    expect(ctx.cache.read).not.toHaveBeenCalled();
    expect(ctx.cache.writeMs).not.toHaveBeenCalled();
  });
});

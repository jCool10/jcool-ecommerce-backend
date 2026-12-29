import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisService } from '@jcool/platform/redis';
import { CATALOG_CACHE_VERSION_KEY } from '../../src/modules/product/infrastructure/catalog/catalog-cache.keys';
import { DrizzleProductRepository } from '../../src/modules/product/infrastructure/catalog/drizzle-product.repository';
import { authHeader } from '../setup/bearer.helper';
import { createTestProduct } from '../setup/fixtures/catalog.fixture';
import { createTestAdminPrincipal } from '../setup/fixtures/principal.fixture';
import { createTestAppWithPool } from '../setup/harness';
import { E2E_METRICS_TOKEN, scrapeMetrics } from '../setup/metrics.helper';
import { resetCatalogCache } from '../setup/reset-cache';
import { resetDatabase } from '../setup/reset-database';
import { sleep } from '../setup/sleep';

const GENERATION_TTL_MS = 500;

describe('Catalog local cache across replicas (integration, real Postgres + Redis)', () => {
  let replicaA: INestApplication;
  let replicaB: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    process.env.METRICS_TOKEN = E2E_METRICS_TOKEN;
    const env = {
      CACHE_L1_ENABLED: 'true',
      CACHE_L1_GENERATION_TTL_MS: String(GENERATION_TTL_MS),
      CATALOG_CACHE_TTL_SEC: '60',
      CACHE_STALE_WINDOW_SEC: '30',
      CACHE_TTL_JITTER_SEC: '10',
    };
    ({ app: replicaA, pool } = await createTestAppWithPool(env));
    ({ app: replicaB } = await createTestAppWithPool(env));
  });

  afterAll(async () => {
    delete process.env.METRICS_TOKEN;
    await Promise.all([replicaA?.close(), replicaB?.close()]);
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    await resetCatalogCache(replicaA);
    await sleep(GENERATION_TTL_MS);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const nameOn = async (replica: INestApplication, slug: string): Promise<string> =>
    (await request(replica.getHttpServer()).get(`/products/${slug}`).expect(200)).body.name;

  async function rename(replica: INestApplication, productId: string, name: string): Promise<void> {
    const { accessToken } = await createTestAdminPrincipal(replica);
    await request(replica.getHttpServer())
      .patch(`/admin/products/${productId}`)
      .set(authHeader(accessToken))
      .send({ name })
      .expect(200);
  }

  it('answers a hot read without Redis, apart from one generation read per window', async () => {
    const { slug } = await createTestProduct(replicaB);
    await nameOn(replicaB, slug);
    await request(replicaB.getHttpServer()).get('/products').expect(200);
    const get = vi.spyOn(replicaB.get(RedisService).getClient(), 'get');
    const hits = async () =>
      (await scrapeMetrics(replicaB)).value('catalog_cache_operations_total', {
        cache: 'catalog',
        result: 'hit_local',
      }) ?? 0;
    const hitsBefore = await hits();

    const startedAt = Date.now();
    for (let read = 0; read < 20; read += 1) {
      await nameOn(replicaB, slug);
      await request(replicaB.getHttpServer()).get('/products').expect(200);
    }
    const windows = Math.ceil((Date.now() - startedAt) / GENERATION_TTL_MS) + 1;

    const catalogReads = get.mock.calls.map(([key]) => String(key)).filter((key) => key.startsWith('catalog:'));
    expect(catalogReads.length).toBeLessThanOrEqual(windows);
    expect(catalogReads.every((key) => key === CATALOG_CACHE_VERSION_KEY)).toBe(true);
    expect(await hits()).toBe(hitsBefore + 40);
  });

  it('shows an admin edit at once on the replica that took it, and on the other within the window', async () => {
    const { productId, slug, name } = await createTestProduct(replicaA);
    expect([await nameOn(replicaA, slug), await nameOn(replicaB, slug)]).toEqual([name, name]);

    await rename(replicaA, productId, 'Renamed On A');
    const editedAt = Date.now();

    expect(await nameOn(replicaA, slug)).toBe('Renamed On A');
    await sleep(Math.max(0, GENERATION_TTL_MS - (Date.now() - editedAt)));
    expect(await nameOn(replicaB, slug)).toBe('Renamed On A');
  });

  it('does not keep a source read that began before an edit and ended after it', async () => {
    const { productId, slug, name } = await createTestProduct(replicaA);
    const source = replicaA.get(DrizzleProductRepository);
    const original = source.findActiveByIdOrSlug.bind(source);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = vi.spyOn(source, 'findActiveByIdOrSlug').mockImplementationOnce(async (idOrSlug) => {
      const product = await original(idOrSlug);
      await held;
      return product;
    });

    const early = nameOn(replicaA, slug);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    await sleep(100);
    await rename(replicaA, productId, 'Renamed Meanwhile');
    release();

    expect(await early).toBe(name);
    expect(await nameOn(replicaA, slug)).toBe('Renamed Meanwhile');
    await sleep(GENERATION_TTL_MS);
    expect(await nameOn(replicaB, slug)).toBe('Renamed Meanwhile');
  });

  // A failover can lose the last writes. Counting up from the older generation would land on one that
  // already has entries, and answer the second edit with the first one's content.
  it('never answers with an earlier edit under a later generation after Redis loses a write', async () => {
    const { productId, slug, name } = await createTestProduct(replicaA);
    const redis = replicaA.get(RedisService).getClient();
    expect(await nameOn(replicaA, slug)).toBe(name);
    const beforeEdits = (await redis.get(CATALOG_CACHE_VERSION_KEY))!;

    await rename(replicaA, productId, 'First Edit');
    expect(await nameOn(replicaA, slug)).toBe('First Edit');
    await redis.set(CATALOG_CACHE_VERSION_KEY, beforeEdits);
    await rename(replicaA, productId, 'Second Edit');
    await sleep(GENERATION_TTL_MS);

    expect([await nameOn(replicaA, slug), await nameOn(replicaB, slug)]).toEqual(['Second Edit', 'Second Edit']);
  });
});

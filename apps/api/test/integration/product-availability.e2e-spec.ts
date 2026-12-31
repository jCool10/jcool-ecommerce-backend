import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestProduct } from '../setup/fixtures/catalog.fixture';
import { createTestAppWithPool } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';
import { type InventoryServiceStub, inventoryServiceStub } from '../setup/inventory-service-stub';
import { E2E_METRICS_TOKEN, scrapeMetrics } from '../setup/metrics.helper';
import { resetCatalogCache } from '../setup/reset-cache';
import { resetDatabase } from '../setup/reset-database';
import { sleep } from '../setup/sleep';

const FRESH_MS = 1_000;
const BREAKER_RESET_MS = 500;
const MAX_IN_FLIGHT = 8;
const BREAKER = { breaker: 'stock_availability' };

describe('Product availability (integration, real Redis, stubbed inventory-service)', () => {
  let stub: InventoryServiceStub;

  beforeAll(async () => {
    stub = await inventoryServiceStub();
  });

  beforeEach(() => {
    stub.reset();
  });

  const read = (app: INestApplication, idOrSlug: string) =>
    request(app.getHttpServer()).get(`/products/${idOrSlug}/availability`);

  async function levelOn(app: INestApplication, slug: string): Promise<string> {
    const { body } = await read(app, slug).expect(200);
    return body.variants[0].availability;
  }

  describe('while the inventory-service answers', () => {
    let replicaA: INestApplication;
    let replicaB: INestApplication;

    beforeAll(async () => {
      const env = { CACHE_L1_ENABLED: 'true', METRICS_TOKEN: E2E_METRICS_TOKEN };
      const { app, pool } = await createTestAppWithPool(env);
      replicaA = app;
      ({ app: replicaB } = await createTestAppWithPool(env));
      await resetDatabase(pool);
      await resetCatalogCache(replicaA);
    });

    afterAll(async () => {
      await Promise.all([replicaA?.close(), replicaB?.close()]);
    });

    it('answers a level per variant to an anonymous reader, by slug or id, and never a count', async () => {
      const { productId, slug, variantId } = await createTestProduct(replicaA);
      stub.setStock(variantId, 3);
      const askedAt = Date.now();

      const { body } = await read(replicaA, slug).expect(200);

      expect(body).toEqual({
        productId,
        asOf: expect.any(String),
        variants: [{ variantId, availability: 'LOW_STOCK' }],
      });
      expect(Date.parse(body.asOf)).toBeGreaterThanOrEqual(askedAt);
      expect((await read(replicaA, productId).expect(200)).body).toEqual(body);
    });

    it('404s a product that does not exist or is not on sale, and asks nothing about it', async () => {
      const { slug } = await createTestProduct(replicaA, { status: 'ARCHIVED' });

      await read(replicaA, slug).expect(404);
      await read(replicaA, 'no-such-product').expect(404);
      await read(replicaA, testId()).expect(404);

      expect(stub.calls).toBe(0);
    });

    it('shows a sell-out on both replicas within two seconds of it', async () => {
      const { slug, variantId } = await createTestProduct(replicaA);
      stub.setStock(variantId, 1);
      expect(await levelOn(replicaA, slug)).toBe('LOW_STOCK');
      // Read late in the entry's life, so a tier that restarted the clock would show.
      await sleep(FRESH_MS * 0.8);
      expect(await levelOn(replicaB, slug)).toBe('LOW_STOCK');

      stub.setStock(variantId, 0);
      const soldOutAt = Date.now();
      let lastInStockAt = soldOutAt;
      while (Date.now() - soldOutAt < 2_000) {
        const levels = [await levelOn(replicaA, slug), await levelOn(replicaB, slug)];
        if (levels.some((level) => level !== 'OUT_OF_STOCK')) lastInStockAt = Date.now();
        await sleep(20);
      }

      expect(lastInStockAt - soldOutAt).toBeLessThan(FRESH_MS + 200);
    });

    it('never answers a page nobody opened for a while with the level it had then', async () => {
      const { slug, variantId } = await createTestProduct(replicaA);
      stub.setStock(variantId, 10);
      await levelOn(replicaA, slug);

      stub.setStock(variantId, 0);
      await sleep(FRESH_MS + 200);

      expect([await levelOn(replicaA, slug), await levelOn(replicaB, slug)]).toEqual(['OUT_OF_STOCK', 'OUT_OF_STOCK']);
    });

    it('asks once for a crowd opening the same product on both replicas', async () => {
      const { slug, variantId } = await createTestProduct(replicaA);
      stub.setStock(variantId, 10);
      stub.delay(100);

      const levels = await Promise.all(
        Array.from({ length: 40 }, (_, i) => levelOn(i % 2 === 0 ? replicaA : replicaB, slug)),
      );

      expect(new Set(levels)).toEqual(new Set(['IN_STOCK']));
      expect(stub.calls).toBe(1);
    });

    it('counts its lookups under its own cache label', async () => {
      const { slug, variantId } = await createTestProduct(replicaA);
      stub.setStock(variantId, 10);
      const missesOf = async (cache: string) =>
        (await scrapeMetrics(replicaA)).value('catalog_cache_operations_total', { cache, result: 'miss' }) ?? 0;
      await request(replicaA.getHttpServer()).get(`/products/${slug}`).expect(200);
      const before = { catalog: await missesOf('catalog'), availability: await missesOf('availability') };

      await levelOn(replicaA, slug);

      expect(await missesOf('availability')).toBe(before.availability + 1);
      expect(await missesOf('catalog')).toBe(before.catalog);
    });
  });

  describe('while the inventory-service is down', () => {
    let app: INestApplication;

    // One app per test: the breaker counts a rolling window, so what one test did to it dilutes the next.
    beforeEach(async () => {
      const created = await createTestAppWithPool({
        INVENTORY_SERVICE_TIMEOUT_MS: '500',
        BREAKER_ENABLED: 'true',
        BREAKER_VOLUME_THRESHOLD: '5',
        BREAKER_ERROR_THRESHOLD_PCT: '50',
        BREAKER_RESET_TIMEOUT_MS: String(BREAKER_RESET_MS),
        HTTP_MAX_IN_FLIGHT: String(MAX_IN_FLIGHT),
        METRICS_TOKEN: E2E_METRICS_TOKEN,
      });
      app = created.app;
      await resetDatabase(created.pool);
      await resetCatalogCache(app);
    });

    afterEach(async () => {
      await app?.close();
    });

    it.each([503, 'hang'] as const)(
      'answers UNKNOWN on %s, keeps the product page up, then recovers',
      async (fault) => {
        const { slug, variantId } = await createTestProduct(app);
        stub.setStock(variantId, 10);
        const page = await request(app.getHttpServer()).get(`/products/${slug}`).expect(200);
        stub.fail(fault);

        for (let attempt = 0; attempt < 8; attempt += 1) {
          const startedAt = Date.now();
          expect(await levelOn(app, slug)).toBe('UNKNOWN');
          expect(Date.now() - startedAt).toBeLessThan(1_000);
        }
        expect((await request(app.getHttpServer()).get(`/products/${slug}`).expect(200)).body).toEqual(page.body);
        expect((await scrapeMetrics(app)).value('circuit_breaker_state', BREAKER)).toBe(2);

        stub.recover();
        await expect
          .poll(() => levelOn(app, slug), { timeout: BREAKER_RESET_MS + 2_000, interval: 50 })
          .toBe('IN_STOCK');
      },
    );

    it('leaves room for the product page while a crowd waits on a hung service', async () => {
      const { slug } = await createTestProduct(app);
      const page = () => request(app.getHttpServer()).get(`/products/${slug}`);
      await page().expect(200);
      stub.fail('hang');

      const crowd = Array.from({ length: MAX_IN_FLIGHT }, () => levelOn(app, slug));
      // Past the grace of those who joined, and well before the hung call itself times out.
      await sleep(200);

      await page().expect(200);
      expect(new Set(await Promise.all(crowd))).toEqual(new Set(['UNKNOWN']));
    });

    it('keeps the circuit closed on a refused token, which is ours to fix', async () => {
      const { slug } = await createTestProduct(app);
      stub.fail(401);

      for (let attempt = 0; attempt < 8; attempt += 1) expect(await levelOn(app, slug)).toBe('UNKNOWN');

      expect((await scrapeMetrics(app)).value('circuit_breaker_state', BREAKER)).toBe(0);
    });
  });
});

import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import { authHeader } from '../setup/bearer.helper';
import { sagaEngine } from '../setup/fixtures/checkout-saga.fixture';
import { addToCart, seedSellableSku } from '../setup/fixtures/order-flow.fixture';
import { createTestPrincipal } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetSagasAndDatabaseBeforeEach } from '../setup/harness';
import { idempotencyKeyHeader } from '../setup/idempotency.helper';
import { type InventoryServiceStub, inventoryServiceStub } from '../setup/inventory-service-stub';
import { E2E_METRICS_TOKEN, scrapeMetrics } from '../setup/metrics.helper';

const ORIGIN = 'https://shop.jcool.test';
const IN_FLIGHT = { limit: 'in_flight' };

describe('Checkout admission (integration, real Postgres + Temporal)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  let inventoryService: InventoryServiceStub;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool({
      CHECKOUT_MAX_IN_FLIGHT: '1',
      CHECKOUT_RETRY_AFTER_SEC: '9',
      METRICS_TOKEN: E2E_METRICS_TOKEN,
      CORS_ORIGINS: ORIGIN,
      SAGA_RETRY_BASE_MS: '100',
      SAGA_RETRY_CAP_MS: '500',
      BREAKER_VOLUME_THRESHOLD: '1000',
    }));
    inventoryService = await inventoryServiceStub();
  });
  closeAppAfterAll(() => app);
  resetSagasAndDatabaseBeforeEach(
    () => [app],
    () => pool,
  );

  const server = () => app.getHttpServer();

  async function buyer(variantId: string) {
    const { user, accessToken } = await createTestPrincipal(app);
    await addToCart(app, accessToken, variantId);
    const key = idempotencyKeyHeader();
    return {
      userId: user.id,
      token: accessToken,
      checkout: () => request(server()).post('/orders').set(authHeader(accessToken)).set(key).set('Origin', ORIGIN),
    };
  }

  it('lets a browser on the shop origin send the key every checkout must carry', async () => {
    const preflight = await request(server())
      .options('/orders')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,idempotency-key,prefer')
      .expect(204);

    expect(preflight.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(preflight.headers['access-control-allow-headers'].toLowerCase().split(',')).toEqual(
      expect.arrayContaining(['authorization', 'idempotency-key', 'prefer']),
    );
  });

  it('counts a checkout refused for its cart under the 400 the buyer got', async () => {
    const { accessToken } = await createTestPrincipal(app);
    const labels = { method: 'POST', route: '/orders', status_code: '400' };
    const before = (await scrapeMetrics(app)).value('http_requests_total', labels) ?? 0;

    await request(server()).post('/orders').set(authHeader(accessToken)).set(idempotencyKeyHeader()).expect(400);

    expect((await scrapeMetrics(app)).value('http_requests_total', labels)).toBe(before + 1);
  });

  it('counts a checkout that got no answer in time under its 503', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const { checkout } = await buyer(variantId);
    const labels = { method: 'POST', route: '/orders', status_code: '503' };
    const before = (await scrapeMetrics(app)).value('http_requests_total', labels) ?? 0;
    inventoryService.hang('try', { times: 1 });

    await checkout().expect(503);

    expect((await scrapeMetrics(app)).value('http_requests_total', labels)).toBe(before + 1);
  });

  it('refuses a checkout over the limit without a trace, still serves reads, and places it on the retry', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const first = await buyer(variantId);
    const late = await buyer(variantId);
    const startSaga = vi.spyOn(sagaEngine(app), 'reserve');
    const refusedBefore = (await scrapeMetrics(app)).value('checkout_admission_refused_total', IN_FLIGHT) ?? 0;
    inventoryService.hang('try', { times: 1 });
    const held = Promise.allSettled([first.checkout()]);
    await expect.poll(() => inventoryService.calls('try'), { timeout: 5_000 }).toBe(1);

    const refused = await late.checkout();

    expect(refused.status).toBe(503);
    expect(refused.headers['retry-after']).toBe('9');
    expect(refused.headers['access-control-allow-origin']).toBe(ORIGIN);
    // Without them the storefront's script cannot read how long to wait, or where to follow a queued checkout.
    expect(refused.headers['access-control-expose-headers'].split(',')).toEqual([
      'Retry-After',
      'Location',
      'Preference-Applied',
    ]);
    expect((await db.select().from(schema.orders)).map(({ userId }) => userId)).toEqual([first.userId]);
    const scopes = (await db.select().from(schema.idempotencyKeys)).map(({ scope }) => scope);
    expect(scopes).not.toContain(`user:${late.userId}`);
    expect(startSaga).toHaveBeenCalledOnce();
    expect((await scrapeMetrics(app)).value('checkout_admission_refused_total', IN_FLIGHT)).toBe(refusedBefore + 1);
    await request(server()).get('/orders').set(authHeader(late.token)).expect(200);

    await held;
    const placed = await late.checkout().expect(201);
    expect((await late.checkout().expect(201)).body.id).toBe(placed.body.id);
  });
});

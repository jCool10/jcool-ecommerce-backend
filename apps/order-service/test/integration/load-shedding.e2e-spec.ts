import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import { authHeader } from '../setup/bearer.helper';
import { sagaEngine } from '../setup/fixtures/checkout-saga.fixture';
import { addToCart, seedSellableSku } from '../setup/fixtures/order-flow.fixture';
import { createTestPrincipal } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetSagasAndDatabaseBeforeEach } from '../setup/harness';
import { idempotencyKeyHeader } from '../setup/idempotency.helper';
import { type InventoryServiceStub, inventoryServiceStub } from '../setup/inventory-service-stub';
import { E2E_METRICS_TOKEN, metricsAuthHeader, scrapeMetrics } from '../setup/metrics.helper';
import { sleep } from '../setup/sleep';

const MAX_IN_FLIGHT = 2;
// Unlike the saga's own 503, which carries CHECKOUT_RETRY_AFTER_SEC (7).
const SHED_RETRY_AFTER_SEC = '3';
const ORIGIN = 'https://shop.jcool.test';

describe('Load shedding (integration, real Postgres + Temporal)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  let inventoryService: InventoryServiceStub;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool({
      HTTP_MAX_IN_FLIGHT: String(MAX_IN_FLIGHT),
      HTTP_SHED_RETRY_AFTER_SEC: SHED_RETRY_AFTER_SEC,
      METRICS_TOKEN: E2E_METRICS_TOKEN,
      CORS_ORIGINS: ORIGIN,
      SAGA_RETRY_BASE_MS: '100',
      SAGA_RETRY_CAP_MS: '500',
      // Every test hangs Trys on purpose; the inventory breaker must not open between them.
      BREAKER_VOLUME_THRESHOLD: '1000',
    }));
    inventoryService = await inventoryServiceStub();
  });
  closeAppAfterAll(() => app);
  resetSagasAndDatabaseBeforeEach(
    () => [app],
    () => pool,
  );
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const server = () => app.getHttpServer();

  async function buyer(variantId: string) {
    const { user, accessToken } = await createTestPrincipal(app);
    await addToCart(app, accessToken, variantId);
    const key = idempotencyKeyHeader();
    return {
      userId: user.id,
      checkout: () => request(server()).post('/orders').set(authHeader(accessToken)).set(key).set('Origin', ORIGIN),
    };
  }

  /** Fills every slot with a checkout whose stock hold never answers. */
  async function fillWithHeldCheckouts(variantId: string) {
    const buyers = await Promise.all(Array.from({ length: MAX_IN_FLIGHT }, () => buyer(variantId)));
    inventoryService.hang('try', { times: MAX_IN_FLIGHT });
    const requests = buyers.map(({ checkout }) => checkout());
    const answers = Promise.allSettled(requests);
    await expect.poll(() => inventoryService.calls('try'), { timeout: 5_000 }).toBe(MAX_IN_FLIGHT);
    return { userIds: buyers.map(({ userId }) => userId), requests, answers };
  }

  it('refuses the checkout over the limit before it writes an order, a key or a saga', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const late = await buyer(variantId);
    const startSaga = vi.spyOn(sagaEngine(app), 'reserve');
    const held = await fillWithHeldCheckouts(variantId);

    const refused = await late.checkout();

    expect(refused.status).toBe(503);
    expect(refused.headers['retry-after']).toBe(SHED_RETRY_AFTER_SEC);
    expect(refused.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect((await db.select().from(schema.orders)).map(({ userId }) => userId).sort()).toEqual(held.userIds.sort());
    const scopes = (await db.select().from(schema.idempotencyKeys)).map(({ scope }) => scope);
    expect(scopes).not.toContain(`user:${late.userId}`);
    expect(startSaga).toHaveBeenCalledTimes(MAX_IN_FLIGHT);

    await held.answers;
  });

  it('places exactly one order when the refused checkout is sent again with its key', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const late = await buyer(variantId);
    const held = await fillWithHeldCheckouts(variantId);
    expect((await late.checkout()).headers['retry-after']).toBe(SHED_RETRY_AFTER_SEC);
    await held.answers;

    const placed = await late.checkout().expect(201);
    const replayed = await late.checkout().expect(201);

    expect(replayed.body.id).toBe(placed.body.id);
    const orders = (await db.select().from(schema.orders)).filter(({ userId }) => userId === late.userId);
    expect(orders.map(({ id }) => id)).toEqual([placed.body.id]);
  });

  it('answers health and metrics while every slot is taken, and counts what it refused', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const refusedBefore = (await scrapeMetrics(app)).value('http_requests_shed_total', { method: 'GET' }) ?? 0;
    const held = await fillWithHeldCheckouts(variantId);

    await request(server()).get('/orders').expect(503);
    await request(server()).get('/health/live').expect(200);
    await request(server()).get('/health/ready').expect(200);
    await request(server()).get('/metrics').set(metricsAuthHeader()).expect(200);
    const metrics = await scrapeMetrics(app);
    expect(metrics.value('http_requests_in_flight')).toBe(MAX_IN_FLIGHT);
    expect(metrics.value('http_requests_shed_total', { method: 'GET' })).toBe(refusedBefore + 1);

    await held.answers;
  });

  it('keeps the slots of clients that went away until their checkouts are decided', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const held = await fillWithHeldCheckouts(variantId);

    for (const pending of held.requests) pending.abort();
    await sleep(300);

    // The Trys still hang, so both checkouts are still being worked on.
    await request(server()).get('/orders').expect(503);
    // 401: past the limit, refused by the auth guard.
    await expect.poll(async () => (await request(server()).get('/orders')).status, { timeout: 10_000 }).toBe(401);
  });
});

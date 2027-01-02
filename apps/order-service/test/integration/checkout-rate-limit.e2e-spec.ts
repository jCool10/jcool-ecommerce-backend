import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisService } from '@jcool/platform/redis';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import {
  CHECKOUT_RATE_LIMIT,
  type CheckoutRateLimitPort,
} from '../../src/modules/order/application/ports/checkout-rate-limit.port';
import {
  IDEMPOTENCY_STORE,
  type IdempotencyStorePort,
} from '../../src/modules/order/application/ports/idempotency-store.port';
import {
  CHECKOUT_RATE_BURST_MS,
  CHECKOUT_RATE_KEY,
} from '../../src/modules/order/infrastructure/redis-checkout-rate-limit';
import { authHeader } from '../setup/bearer.helper';
import { addToCart, seedSellableSku } from '../setup/fixtures/order-flow.fixture';
import { createTestPrincipal } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetSagasAndDatabaseBeforeEach } from '../setup/harness';
import { idempotencyKeyHeader } from '../setup/idempotency.helper';
import { E2E_METRICS_TOKEN, scrapeMetrics } from '../setup/metrics.helper';
import { withRedisDown } from '../setup/redis-outage';
import { sleep } from '../setup/sleep';

const PER_SEC = 1;
const BURST = (CHECKOUT_RATE_BURST_MS / 1000) * PER_SEC;
const RATE_ENV = {
  CHECKOUT_ADMIT_PER_SEC: String(PER_SEC),
  CHECKOUT_RETRY_AFTER_SEC: '9',
  METRICS_TOKEN: E2E_METRICS_TOKEN,
};

describe('Checkout rate limit (integration, real Redis + Postgres + Temporal)', () => {
  let app: INestApplication;
  let replica: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool(RATE_ENV));
    ({ app: replica } = await createTestAppWithPool(RATE_ENV));
  });
  closeAppAfterAll(() => replica);
  closeAppAfterAll(() => app);
  resetSagasAndDatabaseBeforeEach(
    () => [app, replica],
    () => pool,
  );
  beforeEach(async () => {
    await redis().del(CHECKOUT_RATE_KEY);
  });

  const redis = () => app.get(RedisService).getClient();
  const limitOf = (of: INestApplication) => of.get<CheckoutRateLimitPort>(CHECKOUT_RATE_LIMIT, { strict: false });
  const spend = async () => {
    for (let i = 0; i < BURST; i++) await limitOf(app).spend();
  };
  /** How far ahead of now the bucket is full again, in ms. */
  const ahead = async () => Number(await redis().get(CHECKOUT_RATE_KEY)) - Date.now();

  async function buyer(variantId: string) {
    const { user, accessToken } = await createTestPrincipal(app);
    await addToCart(app, accessToken, variantId);
    const key = idempotencyKeyHeader();
    return {
      userId: user.id,
      key,
      checkout: () => request(app.getHttpServer()).post('/orders').set(authHeader(accessToken)).set(key),
    };
  }

  it('refuses a new order over the rate without a trace, and places it on the retry', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const late = await buyer(variantId);
    const labels = { limit: 'rate' };
    const refusedBefore = (await scrapeMetrics(app)).value('checkout_admission_refused_total', labels) ?? 0;
    await spend();

    const refused = await late.checkout();

    expect(refused.status).toBe(503);
    expect(refused.headers['retry-after']).toBe('9');
    expect(refused.body).toMatchObject({ statusCode: 503, message: 'Checkout is overloaded, retry later' });
    expect(await db.select().from(schema.orders)).toEqual([]);
    expect(await db.select().from(schema.idempotencyKeys)).toEqual([]);
    expect((await scrapeMetrics(app)).value('checkout_admission_refused_total', labels)).toBe(refusedBefore + 1);

    await sleep(1_100 / PER_SEC);
    await late.checkout().expect(201);
  });

  it('refuses without a commit in Postgres', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const late = await buyer(variantId);
    await spend();
    const writes = vi.spyOn(app.get<IdempotencyStorePort>(IDEMPOTENCY_STORE, { strict: false }), 'tryInsertInProgress');

    await late.checkout().expect(503);

    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it('replays a stored answer while the rate is spent, and counts no refusal', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const first = await buyer(variantId);
    const placed = await first.checkout().expect(201);
    const refused = async () =>
      (await scrapeMetrics(app)).value('checkout_admission_refused_total', { limit: 'rate' }) ?? 0;
    await spend();
    const refusedBefore = await refused();

    const replayed = await first.checkout().expect(201);

    expect(replayed.body).toEqual(placed.body);
    expect(await refused()).toBe(refusedBefore);
  });

  it('answers a retry of a placed order while the rate is spent', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const first = await buyer(variantId);
    const placed = await first.checkout().expect(201);
    // Drops the stored answer, so the retry has to reach the checkout itself.
    await db.delete(schema.idempotencyKeys);
    await spend();

    const retried = await first.checkout().expect(201);

    expect(retried.body.id).toBe(placed.body.id);
  });

  it('keeps the other answers of a used key while the rate is spent', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const first = await buyer(variantId);
    await first.checkout().expect(201);
    await spend();

    await first.checkout().send({ note: 'another body' }).expect(422);

    await db.update(schema.idempotencyKeys).set({ status: 'IN_PROGRESS', responseStatus: null, responseBody: null });
    await first.checkout().expect(409);
  });

  it("does not let a buyer in on another buyer's key", async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const first = await buyer(variantId);
    await first.checkout().expect(201);
    const second = await buyer(variantId);
    await spend();

    await second.checkout().set(first.key).expect(503);
  });

  it('spends nothing on a buyer who has too many open orders', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 10 });
    const capped = await buyer(variantId);
    await capped.checkout().expect(201);
    const [placed] = await db.select().from(schema.orders);
    await db
      .insert(schema.orders)
      .values([1, 2].map(() => ({ ...placed, id: randomUUID(), idempotencyKey: randomUUID() })));
    await redis().del(CHECKOUT_RATE_KEY);

    await capped.checkout().set(idempotencyKeyHeader()).expect(409);

    expect(await redis().exists(CHECKOUT_RATE_KEY)).toBe(0);
  });

  it('shares one rate between replicas', async () => {
    for (let i = 0; i < BURST; i++) await limitOf(i % 2 === 0 ? app : replica).spend();

    expect(await limitOf(app).hasRoom()).toBe(false);
    expect(await limitOf(replica).hasRoom()).toBe(false);
  });

  it('owes the turns taken past the burst, up to one more burst', async () => {
    await spend();
    await limitOf(app).spend();

    await sleep(1_100 / PER_SEC);
    expect(await limitOf(app).hasRoom()).toBe(false);
    await sleep(1_000 / PER_SEC);
    expect(await limitOf(app).hasRoom()).toBe(true);

    for (let i = 0; i < BURST * 4; i++) await limitOf(app).spend();
    expect(await ahead()).toBeLessThanOrEqual(2 * CHECKOUT_RATE_BURST_MS + 100);
    expect(await limitOf(app).hasRoom()).toBe(false);
  });

  it('writes nothing on a look, which Redis would have to fsync', async () => {
    await spend();
    const before = await redis().get(CHECKOUT_RATE_KEY);

    expect(await limitOf(app).hasRoom()).toBe(false);

    expect(await redis().get(CHECKOUT_RATE_KEY)).toBe(before);
  });

  it('spends nothing on a look, nor on a checkout with an empty cart', async () => {
    const { accessToken } = await createTestPrincipal(app);

    expect(await limitOf(app).hasRoom()).toBe(true);
    await request(app.getHttpServer())
      .post('/orders')
      .set(authHeader(accessToken))
      .set(idempotencyKeyHeader())
      .expect(400);

    expect(await redis().exists(CHECKOUT_RATE_KEY)).toBe(0);
  });

  it('waits out a small step back of the Redis clock, and starts afresh after a large one', async () => {
    for (const debtMs of [1_000, CHECKOUT_RATE_BURST_MS + 1_000]) {
      await redis().set(CHECKOUT_RATE_KEY, String(Date.now() + CHECKOUT_RATE_BURST_MS + debtMs));
      expect(await limitOf(app).hasRoom()).toBe(false);
    }

    await redis().set(CHECKOUT_RATE_KEY, String(Date.now() + 3_600_000));
    expect(await limitOf(app).hasRoom()).toBe(true);
    await limitOf(app).spend();
    expect(await ahead()).toBeLessThanOrEqual(1_000 / PER_SEC + 100);
  });

  it('hands out turns at the rate, one line for all replicas, and takes none from who gives up', async () => {
    await spend();
    const startedAt = Date.now();

    const turns = await Promise.all([limitOf(app).takeTurn(5_000), limitOf(replica).takeTurn(5_000)]);

    expect(turns).toEqual([true, true]);
    expect(Date.now() - startedAt).toBeGreaterThan(1_800 / PER_SEC);

    const owed = await redis().get(CHECKOUT_RATE_KEY);
    expect(await limitOf(app).takeTurn(200)).toBe(false);
    expect(await redis().get(CHECKOUT_RATE_KEY)).toBe(owed);
  });

  it('lets everything in while Redis is down', async () => {
    await spend();

    await withRedisDown(app, async () => {
      expect(await limitOf(app).hasRoom()).toBe(true);
      await expect(limitOf(app).spend()).resolves.toBeUndefined();
    });
  });
});

import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import {
  CHECKOUT_INTAKE_REPOSITORY,
  type CheckoutIntakeRepositoryPort,
} from '../../src/modules/order/application/ports/checkout-intake-repository.port';
import {
  ProcessCheckoutIntakeUseCase,
  RecoverCheckoutIntakesUseCase,
} from '../../src/modules/order/application/use-cases';
import { MAX_PENDING_ORDERS_PER_USER } from '../../src/modules/order/order.constants';
import { authHeader } from '../setup/bearer.helper';
import { drainDomainEvents } from '../setup/domain-events';
import { repriceSku } from '../setup/fixtures/catalog.fixture';
import { hangAfter, releaseHung, sagaEngine, type HungCall } from '../setup/fixtures/checkout-saga.fixture';
import { auditLedgerInvariants, buyerWithCart, readStock, seedSellableSku } from '../setup/fixtures/order-flow.fixture';
import { newPrincipalToken } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetSagasAndDatabaseBeforeEach } from '../setup/harness';
import { idempotencyKeyHeader } from '../setup/idempotency.helper';
import { inventoryServiceStub } from '../setup/inventory-service-stub';
import { E2E_METRICS_TOKEN, scrapeMetrics } from '../setup/metrics.helper';

const PER_SEC = 20;
const MAX_WAIT_SEC = 30;
const PER_NETWORK = 5;
const SAME_KEY_REQUESTS = 100;
const ASYNC = { Prefer: 'respond-async' };

const QUEUE_ENV = {
  CHECKOUT_INTAKE_ENABLED: 'true',
  CHECKOUT_ADMIT_PER_SEC: String(PER_SEC),
  CHECKOUT_INTAKE_MAX_WAIT_SEC: String(MAX_WAIT_SEC),
  CHECKOUT_INTAKE_MAX_PER_NETWORK: String(PER_NETWORK),
  CHECKOUT_INTAKE_MAX_IN_FLIGHT: String(SAME_KEY_REQUESTS),
  CHECKOUT_MAX_IN_FLIGHT: String(SAME_KEY_REQUESTS),
  CHECKOUT_INTAKE_CONCURRENCY: '4',
  DB_POOL_MAX: '20',
  // One address per buyer, as through the gateway.
  TRUST_PROXY: '1',
  METRICS_TOKEN: E2E_METRICS_TOKEN,
};

/** No worker runs: every test decides when a message is delivered and what becomes of it. */
describe('Queued checkout (integration, real Postgres + Redis + Temporal)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool(QUEUE_ENV));
  });
  closeAppAfterAll(() => app);
  resetSagasAndDatabaseBeforeEach(
    () => [app],
    () => pool,
  );
  afterEach(() => releaseHung());

  const intakes = () => app.get<CheckoutIntakeRepositoryPort>(CHECKOUT_INTAKE_REPOSITORY, { strict: false });
  const processor = () => app.get(ProcessCheckoutIntakeUseCase, { strict: false });
  const recover = () => app.get(RecoverCheckoutIntakesUseCase, { strict: false }).execute();
  const drain = () => drainDomainEvents(app, { maxPasses: 6 });
  const allOrders = () => db.select().from(schema.orders);
  const lapseLeases = () => pool.query("UPDATE checkout_intakes SET lease_until = now() - interval '1 second'");
  const expireAll = () => pool.query("UPDATE checkout_intakes SET expires_at = now() - interval '1 second'");

  let lastAddress = 0;
  const nextAddress = () => `203.0.113.${(lastAddress = (lastAddress % 250) + 1)}`;

  function client(token: string, address = nextAddress()) {
    const post = (key: Record<string, string>) =>
      request(app.getHttpServer()).post('/orders').set(authHeader(token)).set('X-Forwarded-For', address).set(key);
    return {
      token,
      queue: (key = idempotencyKeyHeader()) => post(key).set(ASYNC),
      placeNow: (key = idempotencyKeyHeader()) => post(key),
      follow: (location: string) => request(app.getHttpServer()).get(location).set(authHeader(token)),
    };
  }
  const buyer = async (variantId: string, address?: string) => client(await buyerWithCart(app, variantId), address);

  async function queued(onHand = 5) {
    const sku = await seedSellableSku(app, { onHand });
    const by = await buyer(sku.variantId);
    const accepted = await by.queue().expect(202);
    return { sku, by, id: accepted.body.id as string, location: accepted.headers.location };
  }

  it('answers 202 with where to follow the checkout, then places it at the price the buyer saw', async () => {
    const sku = await seedSellableSku(app, { onHand: 5, priceMinor: 150_000 });
    const by = await buyer(sku.variantId);

    const accepted = await by.queue().expect(202);

    expect(accepted.headers.location).toBe(`/orders/checkouts/${accepted.body.id}`);
    expect(accepted.headers['preference-applied']).toBe('respond-async');
    expect(accepted.body).toMatchObject({ status: 'QUEUED', orderId: null, code: null, estimatedWaitSec: 1 });
    expect(await allOrders()).toEqual([]);

    await repriceSku(app, sku.variantId, 999_000);
    await drain();

    const followed = await by.follow(accepted.headers.location).expect(200);
    expect(followed.body).toMatchObject({ status: 'PLACED', estimatedWaitSec: null });
    const [order] = await allOrders();
    expect(order).toMatchObject({ id: followed.body.orderId, status: 'PENDING', totalAmount: 150_000 });
    await request(app.getHttpServer()).get(`/orders/${order.id}`).set(authHeader(by.token)).expect(200);
    const settled = await scrapeMetrics(app);
    expect(settled.value('checkout_intake_wait_seconds_count', { outcome: 'placed' })).toBe(1);
    expect((await auditLedgerInvariants(app)).violations).toEqual([]);
  });

  it('ends REFUSED when the stock is gone by its turn', async () => {
    const { by, location } = await queued(0);

    await drain();

    expect((await by.follow(location).expect(200)).body).toMatchObject({
      status: 'REFUSED',
      code: 'OUT_OF_STOCK',
      orderId: null,
    });
  });

  it('shows a checkout to its buyer alone', async () => {
    const { location } = await queued();
    const stranger = client(await newPrincipalToken(app));

    await stranger.follow(location).expect(404);
    await request(app.getHttpServer()).get(location).expect(401);
  });

  it('refuses an empty cart at once, as the synchronous checkout does', async () => {
    await client(await newPrincipalToken(app))
      .queue()
      .expect(400);

    expect(await db.select().from(schema.checkoutIntakes)).toEqual([]);
  });

  describe('one key, one order', () => {
    it(`places one order for ${SAME_KEY_REQUESTS} requests under one key`, async () => {
      const { variantId } = await seedSellableSku(app, { onHand: 5 });
      const by = await buyer(variantId);
      const key = idempotencyKeyHeader();

      const answers = await Promise.all(Array.from({ length: SAME_KEY_REQUESTS }, () => by.queue(key)));

      expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([202]));
      expect(new Set(answers.map(({ body }) => body.id as string)).size).toBe(1);
      await drain();
      expect(await allOrders()).toHaveLength(1);
    });

    it('replays the order to an async request under the key of a synchronous one', async () => {
      const { variantId } = await seedSellableSku(app, { onHand: 5 });
      const by = await buyer(variantId);
      const key = idempotencyKeyHeader();
      const placed = await by.placeNow(key).expect(201);

      expect((await by.queue(key).expect(201)).body.id).toBe(placed.body.id);
      // Without the stored answer too, once that has been swept, and by the order's own copy of the key.
      await db.delete(schema.idempotencyKeys);
      expect((await by.queue(key).expect(201)).body.id).toBe(placed.body.id);
      await db.delete(schema.orderRequestKeys);
      await db.delete(schema.idempotencyKeys);
      expect((await by.queue(key).expect(201)).body.id).toBe(placed.body.id);
      expect(await allOrders()).toHaveLength(1);
    });

    it('points a synchronous request at the checkout queued under its key, before and after it ended', async () => {
      const { variantId } = await seedSellableSku(app, { onHand: 5 });
      const by = await buyer(variantId);
      const key = idempotencyKeyHeader();
      const { body } = await by.queue(key).expect(202);

      expect((await by.placeNow(key).expect(202)).body).toMatchObject({ id: body.id, status: 'QUEUED' });
      await drain();
      expect((await by.placeNow(key).expect(202)).body).toMatchObject({ id: body.id, status: 'PLACED' });
      expect(await allOrders()).toHaveLength(1);
    });

    it('writes one order when both kinds race under one key', async () => {
      const { variantId } = await seedSellableSku(app, { onHand: 50 });
      const buyers = await Promise.all(Array.from({ length: 6 }, () => buyer(variantId)));

      const answers = await Promise.all(
        buyers.flatMap((by) => {
          const key = idempotencyKeyHeader();
          return [by.placeNow(key), by.queue(key), by.placeNow(key), by.queue(key)];
        }),
      );
      await drain();

      const statuses = answers.map(({ status }) => status);
      // 503: a synchronous checkout is turned away while anything is queued.
      expect(statuses.filter((status) => ![201, 202, 409, 503].includes(status))).toEqual([]);
      const owners = (await allOrders()).map(({ userId }) => userId);
      expect(owners).toHaveLength(buyers.length);
      expect(new Set(owners).size).toBe(buyers.length);
    });
  });

  describe('limits', () => {
    it('gives one buyer no more places than they may have open orders, queued or not', async () => {
      const { variantId } = await seedSellableSku(app, { onHand: 50 });
      const by = await buyer(variantId);
      await by.placeNow().expect(201);

      const answers = await Promise.all(Array.from({ length: 10 }, () => by.queue()));

      const free = MAX_PENDING_ORDERS_PER_USER - 1;
      expect(answers.filter(({ status }) => status === 202)).toHaveLength(free);
      expect(answers.filter(({ status }) => status === 409)).toHaveLength(10 - free);
      await drain();
      expect(await allOrders()).toHaveLength(MAX_PENDING_ORDERS_PER_USER);
      await by.placeNow().expect(409);
    });

    it('gives one network no more than its share, however many accounts it has', async () => {
      const { variantId } = await seedSellableSku(app, { onHand: 50 });
      const shared = nextAddress();
      const crowd = await Promise.all(Array.from({ length: PER_NETWORK * 2 }, () => buyer(variantId, shared)));

      const statuses = (await Promise.all(crowd.map((by) => by.queue()))).map(({ status }) => status);

      expect(statuses.filter((status) => status === 202)).toHaveLength(PER_NETWORK);
      expect(statuses.filter((status) => status === 429)).toHaveLength(PER_NETWORK);
      await (await buyer(variantId)).queue().expect(202);
      await drain();
      await crowd[statuses.indexOf(429)].queue().expect(202);
    });

    it('refuses at once what could not be placed in time, and who would skip the queue', async () => {
      const { variantId } = await seedSellableSku(app, { onHand: 5 });
      const by = await buyer(variantId);
      await pool.query(
        `INSERT INTO checkout_intakes (id, user_id, idempotency_key, order_id, currency, lines, expires_at, created_at)
         SELECT gen_random_uuid(), gen_random_uuid(), 'k' || n, gen_random_uuid(), 'VND', '[]',
                now() + interval '1 hour', now() - interval '1 minute'
         FROM generate_series(1, $1) n`,
        [PER_SEC * MAX_WAIT_SEC - 1],
      );
      const last = await by.queue().expect(202);
      const late = await buyer(variantId);
      const refusals = async () =>
        (await scrapeMetrics(app)).value('checkout_admission_refused_total', { limit: 'queue' }) ?? 0;
      const refusedBefore = await refusals();

      const refused = await late.queue().expect(503);
      await late.placeNow().expect(503);

      expect(refused.headers['retry-after']).toBeDefined();
      expect((await by.follow(last.headers.location)).body.estimatedWaitSec).toBe(MAX_WAIT_SEC);
      const metrics = await scrapeMetrics(app);
      expect(metrics.value('checkout_intake_queued')).toBe(PER_SEC * MAX_WAIT_SEC);
      expect(metrics.value('checkout_intake_oldest_seconds')).toBeGreaterThanOrEqual(59);
      expect(await refusals()).toBe(refusedBefore + 2);
    });
  });

  describe('a worker that dies', () => {
    const orderStatuses = async () => (await allOrders()).map(({ status }) => status);

    const RESUMED = { expired: 0, resumed: 1, taken: 0, failed: 0 };

    async function killAfter(hung: HungCall): Promise<void> {
      processor()
        .takeNext()
        .catch(() => undefined);
      await hung.reached;
      // Nobody else may take it while the lease runs.
      expect(await processor().takeNext()).toBe(false);
      expect((await recover()).resumed).toBe(0);
      await lapseLeases();
    }

    it('after it took the checkout: the next one writes the order', async () => {
      const { by, location } = await queued();
      await killAfter(hangAfter(intakes(), 'claimNext'));
      expect(await allOrders()).toEqual([]);

      expect(await recover()).toEqual(RESUMED);

      expect((await by.follow(location)).body.status).toBe('PLACED');
      expect(await orderStatuses()).toEqual(['PENDING']);
    });

    it('after it wrote the order: the next one asks the saga about that order', async () => {
      const { by, location } = await queued();
      await killAfter(hangAfter(intakes(), 'createOrder'));
      expect(await orderStatuses()).toEqual(['RESERVING']);

      expect(await recover()).toEqual(RESUMED);

      expect((await by.follow(location)).body.status).toBe('PLACED');
      expect(await orderStatuses()).toEqual(['PENDING']);
    });

    it.each([
      { onHand: 0, order: 'REJECTED', ends: 'REFUSED' },
      { onHand: 5, order: 'PENDING', ends: 'PLACED' },
    ])('after the order became $order: the checkout ends $ends', async ({ onHand, order, ends }) => {
      const { by, sku, location } = await queued(onHand);
      await killAfter(hangAfter(sagaEngine(app), 'reserve'));
      expect(await orderStatuses()).toEqual([order]);

      expect(await recover()).toEqual(RESUMED);

      expect((await by.follow(location)).body.status).toBe(ends);
      expect(await orderStatuses()).toEqual([order]);
      expect((await readStock(app, sku.variantId))?.quantityReserved).toBe(order === 'PENDING' ? 1 : 0);
    });

    it('changes nothing when it comes back to life', async () => {
      const { by, location } = await queued();
      await killAfter(hangAfter(intakes(), 'claimNext'));
      await recover();

      releaseHung();
      await drain();

      expect((await by.follow(location)).body.status).toBe('PLACED');
      expect(await orderStatuses()).toEqual(['PENDING']);
    });
  });

  describe('whose turn it is', () => {
    it('is that of the checkout that has waited longest, also once it was queued again', async () => {
      const waiting = [await queued(), await queued(), await queued()];
      const statuses = () =>
        Promise.all(waiting.map(async ({ by, location }) => (await by.follow(location)).body.status as string));
      (await inventoryServiceStub()).hang('try');

      await processor().takeNext();
      expect(await statuses()).toEqual(['QUEUED', 'QUEUED', 'QUEUED']);

      await processor().takeNext();
      expect(await statuses()).toEqual(['PLACED', 'QUEUED', 'QUEUED']);
      await processor().takeNext();
      expect(await statuses()).toEqual(['PLACED', 'PLACED', 'QUEUED']);
    }, 30_000);

    it('comes without a message too', async () => {
      const { by, id, location } = await queued();
      await pool.query('DELETE FROM outbox');
      expect((await recover()).taken).toBe(0);
      await pool.query("UPDATE checkout_intakes SET created_at = now() - interval '11 seconds' WHERE id = $1", [id]);

      expect(await recover()).toEqual({ expired: 0, resumed: 0, taken: 1, failed: 0 });

      expect((await by.follow(location)).body.status).toBe('PLACED');
    });
  });

  it('queues a checkout again when its Try never answered, and places it under a new order', async () => {
    const requeues = async () => (await scrapeMetrics(app)).value('checkout_intake_requeued_total') ?? 0;
    const requeuedBefore = await requeues();
    const { by, sku, location } = await queued();
    (await inventoryServiceStub()).hang('try');

    await drain();

    const { body } = await by.follow(location).expect(200);
    expect(body.status).toBe('PLACED');
    const written = await allOrders();
    expect(written.map(({ status }) => status).sort()).toEqual(['PENDING', 'REJECTED']);
    expect(written.find(({ status }) => status === 'PENDING')?.id).toBe(body.orderId);
    expect((await readStock(app, sku.variantId))?.quantityReserved).toBe(1);
    expect(await requeues()).toBe(requeuedBefore + 1);
  }, 30_000);

  describe('expiry', () => {
    it('ends what nobody got to in time, and its late message writes no order', async () => {
      const { by, sku, location } = await queued();
      await expireAll();

      // It holds up nobody who would be placed at once.
      await (await buyer(sku.variantId)).placeNow().expect(201);
      expect(await recover()).toEqual({ expired: 1, resumed: 0, taken: 0, failed: 0 });
      await drain();

      expect((await by.follow(location)).body).toMatchObject({ status: 'EXPIRED', orderId: null });
      expect(await allOrders()).toHaveLength(1);
      await by.queue().expect(202);
    });

    it('never both expires a checkout and keeps an order for it', async () => {
      const { variantId } = await seedSellableSku(app, { onHand: 50 });
      const buyers = await Promise.all(Array.from({ length: 12 }, () => buyer(variantId)));
      await Promise.all(buyers.map((by) => by.queue().expect(202)));
      const open = await intakes().findOverdue(new Date(Date.now() + 3_600_000), 100);
      expect(open).toHaveLength(buyers.length);

      await Promise.allSettled(open.flatMap((intake) => [processor().takeNext(), processor().expire(intake)]));
      await lapseLeases();
      await recover();

      const live = new Set((await allOrders()).filter(({ status }) => status !== 'REJECTED').map(({ id }) => id));
      const ended = await db.select().from(schema.checkoutIntakes);
      expect(ended.map(({ status }) => status)).toEqual(
        ended.map(({ orderId }) => (live.has(orderId) ? 'PLACED' : 'EXPIRED')),
      );
    });
  });

  it('forgets the address of the client once the checkout has ended', async () => {
    const { id } = await queued();
    const addressOf = async () => {
      const [row] = await db
        .select({ address: schema.checkoutIntakes.clientNetwork })
        .from(schema.checkoutIntakes)
        .where(eq(schema.checkoutIntakes.id, id));
      return row.address;
    };
    expect(await addressOf()).toMatch(/^203\.0\.113\./);

    await drain();

    expect(await addressOf()).toBeNull();
  });

  it('works off what is queued after the queue has been turned off, and queues no more', async () => {
    const { by, location } = await queued();
    const { app: off } = await createTestAppWithPool({ ...QUEUE_ENV, CHECKOUT_INTAKE_ENABLED: 'false' });
    try {
      await drainDomainEvents(off, { maxPasses: 6 });

      const followed = await request(off.getHttpServer()).get(location).set(authHeader(by.token)).expect(200);
      expect(followed.body.status).toBe('PLACED');
      const post = request(off.getHttpServer()).post('/orders').set(authHeader(by.token));
      await post.set({ ...ASYNC, ...idempotencyKeyHeader() }).expect(201);
    } finally {
      await off.close();
    }
  });
});

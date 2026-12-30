import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import { MAX_PENDING_ORDERS_PER_USER } from '../../src/modules/order/order.constants';
import { authHeader } from '../setup/bearer.helper';
import { eventually } from '../setup/eventually';
import { sagaEngine } from '../setup/fixtures/checkout-saga.fixture';
import { addToCart, buyerWithCart, checkout, seedSellableSku } from '../setup/fixtures/order-flow.fixture';
import { idempotencyKeyHeader } from '../setup/idempotency.helper';
import { type InventoryServiceStub, inventoryServiceStub } from '../setup/inventory-service-stub';
import { closeAppAfterAll, createTestAppWithPool, resetSagasAndDatabaseBeforeEach } from '../setup/harness';

const CONTENDERS = 16;

describe('Checkout behind the stock gate', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  let inventory: InventoryServiceStub;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool({ STOCK_GATE_MODE: 'enforce' }));
    inventory = await inventoryServiceStub();
  });
  closeAppAfterAll(() => app);
  resetSagasAndDatabaseBeforeEach(
    () => [app],
    () => pool,
  );
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const checkoutUnder = (token: string, key: string) =>
    request(app.getHttpServer()).post('/orders').set(authHeader(token)).set(idempotencyKeyHeader(key));
  const orderCount = async () => (await db.select({ id: schema.orders.id }).from(schema.orders)).length;

  it('sells the last unit once and turns the rest away before an order or a saga exists', async () => {
    const sku = await seedSellableSku(app, { onHand: 1 });
    const tokens = await Promise.all(Array.from({ length: CONTENDERS }, () => buyerWithCart(app, sku.variantId)));
    const reserve = vi.spyOn(sagaEngine(app), 'reserve');

    const answers = await Promise.all(tokens.map((token) => checkout(app, token)));

    const refused = answers.filter(({ status }) => status === 409);
    expect(answers.filter(({ status }) => status === 201)).toHaveLength(1);
    expect(refused).toHaveLength(CONTENDERS - 1);
    expect(new Set(refused.map(({ body }) => (body as { message: string }).message))).toEqual(
      new Set(['Insufficient stock']),
    );
    expect(reserve).toHaveBeenCalledOnce();
    expect(await orderCount()).toBe(1);
  });

  it('gives a buyer retrying the last unit under the same key the order they already have', async () => {
    const sku = await seedSellableSku(app, { onHand: 1 });
    const token = await buyerWithCart(app, sku.variantId);
    const key = randomUUID();
    const first = await checkoutUnder(token, key).expect(201);
    // As if the answer and the key's record had both been lost.
    await db.delete(schema.idempotencyKeys);

    const retry = await checkoutUnder(token, key).expect(201);

    expect(retry.body.id).toBe(first.body.id);
    expect(await orderCount()).toBe(1);
  });

  it('keeps no place for a user at the cap, so the last unit is still there for another buyer', async () => {
    const plenty = await seedSellableSku(app, { onHand: 10 });
    const last = await seedSellableSku(app, { onHand: 1 });
    const greedy = await buyerWithCart(app, plenty.variantId);
    for (let i = 0; i < MAX_PENDING_ORDERS_PER_USER; i++) await checkout(app, greedy).expect(201);
    await addToCart(app, greedy, last.variantId);

    const answers = await Promise.all(Array.from({ length: 10 }, () => checkout(app, greedy)));

    expect(answers.map(({ status }) => status)).toEqual(Array.from({ length: 10 }, () => 409));
    expect(inventory.gatePlacesCount()).toBe(0);
    await checkout(app, await buyerWithCart(app, last.variantId)).expect(201);
  });

  it('gives the place back when the Try refuses, before the buyer hears of it', async () => {
    const sku = await seedSellableSku(app, { onHand: 1 });
    vi.spyOn(sagaEngine(app), 'reserve').mockResolvedValueOnce('OUT_OF_STOCK');

    await checkout(app, await buyerWithCart(app, sku.variantId)).expect(409);

    expect(inventory.gatePlacesCount()).toBe(0);
    await checkout(app, await buyerWithCart(app, sku.variantId)).expect(201);
  });

  it('sells on when the gate is down, leaving the Try to refuse what is gone', async () => {
    const sku = await seedSellableSku(app, { onHand: 1 });
    inventory.fail('gate-admit', 503, { times: Infinity });

    await checkout(app, await buyerWithCart(app, sku.variantId)).expect(201);
    await checkout(app, await buyerWithCart(app, sku.variantId)).expect(409);

    const statuses = await eventually(
      async () => (await db.select({ status: schema.orders.status }).from(schema.orders)).map(({ status }) => status),
      (current) => !current.includes('RESERVING'),
    );
    expect(statuses.sort()).toEqual(['PENDING', 'REJECTED']);
  });

  it('sells on when the gate hangs instead of failing', async () => {
    const sku = await seedSellableSku(app, { onHand: 1 });
    const token = await buyerWithCart(app, sku.variantId);
    const { reached } = inventory.hang('gate-admit');

    await checkout(app, token).expect(201);

    await reached;
    expect(inventory.stockOf(sku.variantId)).toMatchObject({ reserved: 1 });
  });
});

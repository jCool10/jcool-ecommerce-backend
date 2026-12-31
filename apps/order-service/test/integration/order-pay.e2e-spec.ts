import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ORDER_PAYMENT_PARTICIPANT,
  type OrderPaymentParticipantPort,
} from '../../src/modules/order/application/ports/order-payment-participant.port';
import {
  ORDER_REPOSITORY,
  type OrderRepositoryPort,
} from '../../src/modules/order/application/ports/order-repository.port';
import { OrderItem } from '../../src/modules/order/domain/order-item.entity';
import { Order } from '../../src/modules/order/domain/order.entity';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import {
  SHORT_DEADLINE_CHECKOUT_ENV,
  SHORT_DEADLINE_SESSION_FLOOR_MS,
  shortSessionFloorBeforeEach,
} from '../setup/fixtures/checkout-saga.fixture';
import {
  addToCart,
  auditLedgerInvariants,
  buyerWithCart,
  checkout,
  driveToPaid,
  openSession,
  readOrder,
  readPayment,
  readPaymentOrder,
  readStock,
  seedSellableSku,
} from '../setup/fixtures/order-flow.fixture';
import { createTestPrincipal, newPrincipalToken } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetSagasAndDatabaseBeforeEach } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';
import { type PaymentServiceStub, paymentServiceStub } from '../setup/payment-service-stub';
import { sleep } from '../setup/sleep';

const PRICE = 120_000;
const COMMAND_TIMEOUT_MS = 1_000;

describe('POST /orders/:id/pay (integration, real Temporal, fake Stripe)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  let payment: PaymentServiceStub;

  beforeAll(async () => {
    payment = await paymentServiceStub();
    ({ app, pool, db } = await createTestAppWithPool({
      ...SHORT_DEADLINE_CHECKOUT_ENV,
      PAYMENT_COMMAND_TIMEOUT_MS: String(COMMAND_TIMEOUT_MS),
    }));
  });
  closeAppAfterAll(() => app);
  resetSagasAndDatabaseBeforeEach(
    () => [app],
    () => pool,
  );
  shortSessionFloorBeforeEach();
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function placed(options: { priceMinor?: number; quantity?: number } = {}) {
    const sku = await seedSellableSku(app, { onHand: 20, priceMinor: options.priceMinor ?? PRICE });
    const token = await buyerWithCart(app, sku.variantId, options.quantity ?? 1);
    const res = await checkout(app, token).expect(201);
    return { token, orderId: res.body.id as string, totalMinor: res.body.totalAmountMinor as number };
  }

  const expectCleanLedger = async () => expect((await auditLedgerInvariants(app)).violations).toEqual([]);

  it('opens a session for the order total that dies at the payment deadline', async () => {
    const { token, orderId, totalMinor } = await placed({ quantity: 2 });

    const res = await openSession(app, token, orderId).expect(201);

    const session = await readPayment(app, orderId);
    expect(res.body).toEqual({
      paymentId: session?.paymentId,
      providerSessionId: session?.providerSessionId,
      redirectUrl: expect.any(String),
      clientSecret: expect.any(String),
    });
    const order = await readOrder(app, orderId);
    expect(session).toMatchObject({
      amountMinor: totalMinor,
      currency: 'VND',
      expiresAt: order.paymentDeadlineAt,
      status: 'PENDING',
    });
    expect(await readPaymentOrder(app, orderId)).toMatchObject({ status: 'OPEN', amountMinor: totalMinor });
  });

  it("answers 404 for another buyer's order and for an unknown id", async () => {
    const { orderId } = await placed();
    const stranger = await newPrincipalToken(app);

    await openSession(app, stranger, orderId).expect(404);
    await openSession(app, stranger, testId()).expect(404);
    await expectCleanLedger();
  });

  it('answers 404 for an order the buyer cannot see yet: still RESERVING', async () => {
    const { user, accessToken } = await createTestPrincipal(app);
    const reserving = Order.create(user.id, 'VND', [OrderItem.of(testId(), 'Widget', PRICE, 1)]).reserve(
      new Date(),
      new Date(Date.now() + 60_000),
    );
    const { order } = await app
      .get<OrderRepositoryPort>(ORDER_REPOSITORY)
      .createReserving({ order: reserving, idempotencyKey: null });

    await openSession(app, accessToken, order.id as string).expect(404);
  });

  it('answers 404 for an order the buyer never sees: REJECTED', async () => {
    const sku = await seedSellableSku(app, { onHand: 0 });
    const { user, accessToken } = await createTestPrincipal(app);
    await addToCart(app, accessToken, sku.variantId);
    await checkout(app, accessToken).expect(409);
    const [rejected] = await db.select().from(schema.orders).where(eq(schema.orders.userId, user.id));
    expect(rejected.status).toBe('REJECTED');

    await openSession(app, accessToken, rejected.id).expect(404);
    await expectCleanLedger();
  });

  it('answers 409 once the order has settled', async () => {
    const { token, orderId } = await placed();
    await driveToPaid(app, token, orderId);

    const res = await openSession(app, token, orderId).expect(409);

    expect(res.body.message).toBe('Order is not payable in status PAID');
    await expectCleanLedger();
  });

  it('late in the window hands back the session already open, and opens no new one', async () => {
    const [paying, idle] = [await placed(), await placed()];
    const first = await openSession(app, paying.token, paying.orderId).expect(201);
    const { paymentDeadlineAt } = await readOrder(app, idle.orderId);
    await sleep((paymentDeadlineAt as Date).getTime() - SHORT_DEADLINE_SESSION_FLOOR_MS - Date.now() + 250);

    const again = await openSession(app, paying.token, paying.orderId).expect(201);
    const refused = await openSession(app, idle.token, idle.orderId).expect(409);

    expect(again.body).toMatchObject({
      paymentId: first.body.paymentId,
      providerSessionId: first.body.providerSessionId,
    });
    expect(refused.body.message).toBe('Order is no longer payable');
    expect(await readPaymentOrder(app, idle.orderId)).toBeUndefined();
  });

  it('answers 422 with a code when Stripe will never take the charge', async () => {
    const { token, orderId } = await placed();
    payment.stripeRefusesSession(orderId);

    const res = await openSession(app, token, orderId).expect(422);

    expect(res.body.message).toEqual({ code: 'PAYMENT_REFUSED', reason: 'amount_too_small' });
    expect(await readPayment(app, orderId)).toBeUndefined();
  });

  it('refuses to place an order too cheap to be paid, holding no stock for it', async () => {
    const sku = await seedSellableSku(app, { onHand: 5, priceMinor: 19_999 });
    const { user, accessToken } = await createTestPrincipal(app);
    await addToCart(app, accessToken, sku.variantId);

    const res = await checkout(app, accessToken).expect(422);

    expect(res.body.message).toEqual({ code: 'ORDER_TOTAL_TOO_LOW', minTotalMinor: 20_000, currency: 'VND' });
    expect(await db.select().from(schema.orders).where(eq(schema.orders.userId, user.id))).toEqual([]);
    expect(await readStock(app, sku.variantId)).toMatchObject({ quantityOnHand: 5, quantityReserved: 0 });
  });

  it('answers 409 when payment has already closed the order to new sessions', async () => {
    const { token, orderId } = await placed();
    await app.get<OrderPaymentParticipantPort>(ORDER_PAYMENT_PARTICIPANT).cancel(orderId);

    await openSession(app, token, orderId).expect(409);

    expect((await readOrder(app, orderId)).status).toBe('PENDING');
  });

  it('answers 502 when the provider refuses, leaving no payment attempt behind', async () => {
    const { token, orderId } = await placed();
    payment.fail('session', 503);

    await openSession(app, token, orderId).expect(502);

    expect(await readPayment(app, orderId)).toBeUndefined();
    await openSession(app, token, orderId).expect(201);
  });

  it('answers 502 once the payment-service outlasts the command timeout', async () => {
    const { token, orderId } = await placed();
    const { reached } = payment.hang('session');

    const started = Date.now();
    await openSession(app, token, orderId).expect(502);

    await reached;
    expect(Date.now() - started).toBeLessThan(COMMAND_TIMEOUT_MS + 2_000);
    expect(await readPayment(app, orderId)).toBeUndefined();
  });

  it('opens a session for a total above the int4 ceiling', async () => {
    const { token, orderId, totalMinor } = await placed({ priceMinor: 2_000_000_000, quantity: 2 });
    expect(totalMinor).toBeGreaterThan(2_147_483_647);

    await openSession(app, token, orderId).expect(201);

    expect(await readPayment(app, orderId)).toMatchObject({ amountMinor: totalMinor });
  });
});

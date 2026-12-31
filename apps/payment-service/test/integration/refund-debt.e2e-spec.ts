import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { isProviderUnavailable, paymentRoutes } from '@jcool/internal-contracts';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import { RefreshChargeStandingsUseCase } from '../../src/modules/payment/application/use-cases';
import type { FakeSignerGatewayAdapter } from '../../src/modules/payment/infrastructure/gateway/fake-signer-gateway.adapter';
import { authorizeSession, postWebhook, readPayment, readRefund } from '../setup/fixtures/payment.fixture';
import {
  closeAppAfterAll,
  createTestAppWithFakeGateway,
  internalPost,
  resetDatabaseBeforeEach,
} from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';
import { scrapeMetrics } from '../setup/metrics.helper';
import { disputeEvent, refundEvent, signWebhook } from '../setup/sign-webhook.helper';

const WEBHOOK_SECRET = 'whsec_e2e_refund_debt_secret_0001';
const AMOUNT = 150_000;

// What the alerts read and what an admin may record, whichever way the buyer's money goes back.
describe('Money owed after a failed refund (integration, real Postgres, fake Stripe)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  let gateway: FakeSignerGatewayAdapter;

  beforeAll(async () => {
    ({ app, pool, db, gateway } = await createTestAppWithFakeGateway(WEBHOOK_SECRET));
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  async function captured() {
    const orderId = testId();
    const { body } = await internalPost(app, paymentRoutes.session(orderId))
      .send({ amountMinor: AMOUNT, currency: 'VND', expiresAt: new Date(Date.now() + 3 * 3_600_000).toISOString() })
      .expect(200);
    const intentId = await authorizeSession(app, body.providerSessionId, orderId);
    await internalPost(app, paymentRoutes.capture(orderId)).expect(200, { outcome: 'CAPTURED' });
    return { orderId, intentId };
  }

  const refund = (orderId: string) => internalPost(app, paymentRoutes.refund(orderId)).send({ requestedBy: testId() });

  async function refundFailed() {
    const order = await captured();
    gateway.failRefund(order.intentId, 'refund_fails');
    await refund(order.orderId).expect(409);
    // A day-old debt, so the gauge has something to read.
    await db
      .update(schema.paymentRefunds)
      .set({ createdAt: new Date(Date.now() - 86_400_000) })
      .where(eq(schema.paymentRefunds.orderId, order.orderId));
    return order;
  }

  const settle = (orderId: string, body: object = {}) =>
    internalPost(app, paymentRoutes.settleRefund(orderId)).send({
      settledBy: testId(),
      amountMinor: AMOUNT,
      note: 'bank transfer',
      ...body,
    });

  const deliver = (event: Record<string, unknown>) =>
    postWebhook(app, signWebhook({ secret: WEBHOOK_SECRET, event })).expect(200);

  const gauges = async () => {
    const scrape = await scrapeMetrics(app);
    const owedFor = scrape.value('payment_refund_owed_oldest_seconds') ?? NaN;
    return {
      owed: owedFor >= 86_400 ? 'a day' : owedFor,
      open: scrape.value('payment_disputes_open'),
      awaiting: scrape.value('payment_disputes_awaiting_response'),
    };
  };
  const CLEAR = { owed: 0, open: 0, awaiting: 0 };
  const OWED = { ...CLEAR, owed: 'a day' };

  it('goes on being owed until an admin records the payment, then clears', async () => {
    const { orderId } = await refundFailed();
    const admin = testId();
    expect(await gauges()).toEqual(OWED);
    expect(await readRefund(app, orderId)).toMatchObject({ owedMinor: AMOUNT, settledAt: null });

    await settle(orderId, { settledBy: admin }).expect(200, { outcome: 'SETTLED' });

    expect(await gauges()).toEqual(CLEAR);
    expect(await readRefund(app, orderId)).toMatchObject({
      status: 'FAILED',
      settledAt: expect.any(Date),
      settledBy: admin,
      settledMinor: AMOUNT,
      settlementNote: 'bank transfer',
    });
  });

  it('counts a refund that failed before debts were recorded as owed in full', async () => {
    const { orderId } = await refundFailed();
    await db.update(schema.paymentRefunds).set({ owedMinor: null }).where(eq(schema.paymentRefunds.orderId, orderId));

    expect(await gauges()).toEqual(OWED);
    await settle(orderId).expect(200, { outcome: 'SETTLED' });
  });

  it('lets one of twenty concurrent settlements through', async () => {
    const { orderId } = await refundFailed();

    const answers = await Promise.all(Array.from({ length: 20 }, (_, n) => settle(orderId, { note: `transfer ${n}` })));

    const outcomes = answers.map(({ body }) => body.outcome as string);
    expect(outcomes.filter((outcome) => outcome === 'SETTLED')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === 'IDEMPOTENT')).toHaveLength(19);
    expect((await readRefund(app, orderId)).settlementNote).toBe(`transfer ${outcomes.indexOf('SETTLED')}`);
  });

  it('refuses the debt while the bank disputes the charge, and asks for it again once the shop won', async () => {
    const { orderId, intentId } = await refundFailed();
    const disputeId = gateway.openDispute(intentId);

    await deliver(disputeEvent('created', disputeId));
    expect(await gauges()).toEqual({ owed: 0, open: 1, awaiting: 1 });
    await settle(orderId).expect(409, { outcome: 'DISPUTED' });

    gateway.moveDispute(disputeId, 'under_review');
    await deliver(disputeEvent('updated', disputeId));
    expect(await gauges()).toEqual({ owed: 0, open: 1, awaiting: 0 });

    gateway.moveDispute(disputeId, 'won');
    await deliver(disputeEvent('closed', disputeId));
    expect(await gauges()).toEqual(OWED);
    await settle(orderId).expect(200, { outcome: 'SETTLED' });
  });

  it('goes on asking for a person while Stripe cannot say who has the money, and refuses to guess', async () => {
    const { orderId, intentId } = await refundFailed();
    const disputeId = gateway.openDispute(intentId);
    gateway.moveDispute(disputeId, 'prevented');

    await deliver(disputeEvent('updated', disputeId));

    expect(await gauges()).toEqual({ ...OWED, open: 1 });
    await settle(orderId).expect(409, { outcome: 'DISPUTED' });
  });

  it('finds out within the hour that a dispute ended, when its webhook never came', async () => {
    const refresh = app.get(RefreshChargeStandingsUseCase);
    const { orderId, intentId } = await refundFailed();
    const disputeId = gateway.openDispute(intentId);
    await deliver(disputeEvent('created', disputeId));
    gateway.moveDispute(disputeId, 'won');
    await captured();

    await expect(refresh.execute()).resolves.toEqual({ scanned: 0, errors: 0 });
    await db
      .update(schema.payments)
      .set({ chargeReadAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(schema.payments.orderId, orderId));

    await expect(refresh.execute()).resolves.toEqual({ scanned: 1, errors: 0 });
    expect(await gauges()).toEqual(OWED);

    // An unpaid debt is read back too, dispute or not; a settled one is left alone.
    const longAgo = { chargeReadAt: new Date(Date.now() - 2 * 3_600_000) };
    await db.update(schema.payments).set(longAgo);
    await expect(refresh.execute()).resolves.toEqual({ scanned: 1, errors: 0 });
    await settle(orderId).expect(200);
    await db.update(schema.payments).set(longAgo);
    await expect(refresh.execute()).resolves.toEqual({ scanned: 0, errors: 0 });
  });

  it('reports how long a refund has neither succeeded nor failed, and nothing once it has', async () => {
    const pendingFor = async () => (await scrapeMetrics(app)).value('payment_refund_pending_oldest_seconds') ?? NaN;
    const { orderId, intentId } = await captured();
    expect(await pendingFor()).toBe(0);
    gateway.failRefund(intentId, 'refund_pending');
    await refund(orderId);
    await db.update(schema.paymentRefunds).set({ createdAt: new Date(Date.now() - 7_200_000) });

    expect(await pendingFor()).toBeGreaterThanOrEqual(7_200);

    const { providerRefundId } = await readRefund(app, orderId);
    gateway.settleRefund(providerRefundId as string, 'succeeded');
    await deliver(refundEvent('refund.updated', providerRefundId as string));
    expect(await pendingFor()).toBe(0);
  });

  it('owes nothing more after a lost dispute, and only the rest after a partly lost one', async () => {
    const whole = await refundFailed();
    const wholeDispute = gateway.openDispute(whole.intentId);
    gateway.moveDispute(wholeDispute, 'lost');
    await deliver(disputeEvent('closed', wholeDispute));
    expect(await gauges()).toEqual(CLEAR);
    await settle(whole.orderId).expect(409, { outcome: 'NOT_OWED' });

    const part = await refundFailed();
    const partDispute = gateway.openDispute(part.intentId, 100_000);
    gateway.moveDispute(partDispute, 'lost');
    await deliver(disputeEvent('closed', partDispute));
    expect(await gauges()).toEqual(OWED);
    await settle(part.orderId, { amountMinor: 49_999 }).expect(409, { outcome: 'UNDERPAID', owedMinor: 50_000 });
    await settle(part.orderId, { amountMinor: 50_000 }).expect(200, { outcome: 'SETTLED' });
    expect(await gauges()).toEqual(CLEAR);
  });

  it('ends on the same state when `closed` is delivered before `created`', async () => {
    const { orderId, intentId } = await refundFailed();
    const disputeId = gateway.openDispute(intentId);
    gateway.moveDispute(disputeId, 'lost');

    await deliver(disputeEvent('closed', disputeId));
    await deliver(disputeEvent('created', disputeId));

    expect(await gauges()).toEqual(CLEAR);
    expect(await readRefund(app, orderId)).toMatchObject({ owedMinor: 0 });
  });

  it('finds a dispute no webhook reported when an admin asks, and clears the alert when it is lost', async () => {
    const { orderId, intentId } = await refundFailed();
    const disputeId = gateway.openDispute(intentId);
    expect(await gauges()).toEqual(OWED);

    await settle(orderId).expect(409, { outcome: 'DISPUTED' });
    expect(await gauges()).toEqual({ owed: 0, open: 1, awaiting: 1 });

    gateway.moveDispute(disputeId, 'lost');
    await settle(orderId).expect(409, { outcome: 'NOT_OWED' });
    expect(await gauges()).toEqual(CLEAR);
  });

  it('clears once the rest is refunded in the dashboard', async () => {
    const { orderId, intentId } = await refundFailed();
    await deliver(refundEvent('refund.created', gateway.outOfBandRefund(intentId, 100_000)));
    expect(await readRefund(app, orderId)).toMatchObject({ owedMinor: 50_000 });
    expect(await gauges()).toEqual(OWED);

    await deliver(refundEvent('refund.created', gateway.outOfBandRefund(intentId, 50_000)));

    expect(await gauges()).toEqual(CLEAR);
    await settle(orderId).expect(409, { outcome: 'NOT_OWED' });
    await internalPost(app, paymentRoutes.cancel(orderId)).expect(200, { outcome: 'IDEMPOTENT' });
  });

  it('keeps a settlement as it was when a refund fails late', async () => {
    const { orderId, intentId } = await refundFailed();
    await settle(orderId).expect(200);
    const before = await readRefund(app, orderId);
    const late = gateway.outOfBandRefund(intentId);
    gateway.settleRefund(late, 'failed');

    await deliver(refundEvent('refund.failed', late));

    expect(await readRefund(app, orderId)).toEqual(before);
    expect(await gauges()).toEqual(CLEAR);
  });

  it('counts a dispute of a captured order nobody asked to refund', async () => {
    const { orderId, intentId } = await captured();

    await deliver(disputeEvent('created', gateway.openDispute(intentId)));

    expect(await gauges()).toEqual({ owed: 0, open: 1, awaiting: 1 });
    expect(await readPayment(app, orderId)).toMatchObject({ status: 'SUCCEEDED', disputeStage: 'needs_response' });
    await settle(orderId).expect(409, { outcome: 'NOT_OWED' });
  });

  it('records nothing and answers 503 while Stripe cannot say what is owed', async () => {
    const { orderId, intentId } = await refundFailed();
    gateway.failRefundCalls(intentId);

    const res = await settle(orderId).expect(503);

    expect(isProviderUnavailable(res.status, res.body)).toBe(true);
    expect(res.headers['retry-after']).toBe('1');
    expect(await readRefund(app, orderId)).toMatchObject({ settledAt: null });
  });
});

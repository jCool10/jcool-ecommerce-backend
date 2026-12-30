import { describe, expect, it, vi } from 'vitest';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { PaymentOrderStatus } from '../../domain/payment-order-status';
import { PaymentRefundStatus } from '../../domain/payment-refund-status';
import { PaymentStatus } from '../../domain/payment-status';
import { fakeRefundGateway } from '../../testing/fake-refund-gateway';
import { CHARGE, InMemoryParticipantStore } from '../../testing/in-memory-participant-store';
import { ChargeStandingRecorder } from '../charge-standing-recorder';
import { PaymentGatewayError } from '../ports/payment-gateway.port';
import { SettleFailedRefundUseCase } from './settle-failed-refund.use-case';

const ORDER_ID = '7001';
const PAYMENT_ID = '8001';
const INPUT = { orderId: ORDER_ID, settledBy: '9002', amountMinor: 150_000, note: 'transfer to account 0123' };

function setup(refund: PaymentRefundStatus | null = PaymentRefundStatus.FAILED, failureReason = 'expired_card') {
  const store = new InMemoryParticipantStore();
  const stripe = fakeRefundGateway();
  const intentId = stripe.capture(CHARGE);
  store.seedHeader(ORDER_ID, refund ? PaymentOrderStatus.REFUND_FAILED : PaymentOrderStatus.CAPTURED);
  store.seedPayment({ id: PAYMENT_ID, orderId: ORDER_ID, status: PaymentStatus.SUCCEEDED, intentId });
  if (refund) store.seedRefund({ orderId: ORDER_ID, paymentId: PAYMENT_ID, status: refund, failureReason });
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const useCase = new SettleFailedRefundUseCase(
    store.txRunner,
    store.headerRepo,
    store.paymentRepo,
    store.refundRepo,
    new ChargeStandingRecorder(stripe.port, store.paymentRepo, store.refundRepo),
    fakePinoLogger(log),
  );
  return { store, stripe, intentId, log, useCase };
}

describe('SettleFailedRefundUseCase', () => {
  it('records who paid, how much and why, leaving the header as Stripe left it', async () => {
    const { store, useCase } = setup();

    await expect(useCase.execute(INPUT)).resolves.toEqual({ outcome: 'SETTLED' });

    expect(store.refund(ORDER_ID)).toMatchObject({
      status: PaymentRefundStatus.FAILED,
      owedMinor: 150_000,
      settledAt: expect.any(Date) as unknown,
      settledBy: '9002',
      settledMinor: 150_000,
      settlementNote: INPUT.note,
    });
    expect(store.header(ORDER_ID)?.status).toBe(PaymentOrderStatus.REFUND_FAILED);
  });

  it('writes one audit line, without the note', async () => {
    const { log, useCase } = setup();

    await useCase.execute(INPUT);

    expect(log.info).toHaveBeenCalledExactlyOnceWith(
      { orderId: ORDER_ID, settledBy: '9002', owedMinor: 150_000, settledMinor: 150_000 },
      'refund settled by hand',
    );
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls])).not.toContain(INPUT.note);
  });

  it('keeps the first settlement on a repeat, without asking Stripe again', async () => {
    const { store, stripe, log, useCase } = setup();
    await useCase.execute(INPUT);
    const first = store.refund(ORDER_ID);

    await expect(useCase.execute({ ...INPUT, note: 'again' })).resolves.toEqual({ outcome: 'IDEMPOTENT' });

    expect(store.refund(ORDER_ID)).toEqual(first);
    expect(stripe.readCharge).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('warns when a second admin reports paying the same debt, naming both and no note', async () => {
    const { store, log, useCase } = setup();
    await useCase.execute(INPUT);
    const first = store.refund(ORDER_ID);

    await expect(useCase.execute({ ...INPUT, settledBy: '9003', note: 'mine' })).resolves.toEqual({
      outcome: 'IDEMPOTENT',
    });

    expect(store.refund(ORDER_ID)).toEqual(first);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      {
        orderId: ORDER_ID,
        settledBy: '9003',
        amountMinor: 150_000,
        recorded: { settledBy: '9002', settledMinor: 150_000 },
      },
      expect.any(String),
    );
  });

  it.each([null, PaymentRefundStatus.PENDING, PaymentRefundStatus.SUCCEEDED])(
    'answers NOT_OWED for a refund that reads %s, without asking Stripe',
    async (status) => {
      const { stripe, useCase } = setup(status);

      await expect(useCase.execute(INPUT)).resolves.toEqual({ outcome: 'NOT_OWED' });
      expect(stripe.readCharge).not.toHaveBeenCalled();
    },
  );

  it.each(['needs_response', 'under_review', 'prevented'])(
    'refuses while a dispute reads %s, even one no webhook reported, and records it',
    async (status) => {
      const { store, stripe, intentId, useCase } = setup();
      stripe.disputes.move(stripe.disputes.open(intentId), status);

      await expect(useCase.execute(INPUT)).resolves.toEqual({ outcome: 'DISPUTED' });
      expect(store.refund(ORDER_ID)?.settledAt).toBeNull();
      expect(store.chargeReadings.get(PAYMENT_ID)?.stage).not.toBeNull();
    },
  );

  it('refuses when Stripe failed the refund over a dispute it does not list', async () => {
    const { useCase } = setup(PaymentRefundStatus.FAILED, 'charge_disputed');

    await expect(useCase.execute(INPUT)).resolves.toEqual({ outcome: 'DISPUTED' });
  });

  it('answers NOT_OWED, and records it, once a lost dispute gave the buyer the whole charge', async () => {
    const { store, stripe, intentId, useCase } = setup();
    stripe.disputes.move(stripe.disputes.open(intentId), 'lost');

    await expect(useCase.execute(INPUT)).resolves.toEqual({ outcome: 'NOT_OWED' });
    expect(store.refund(ORDER_ID)).toMatchObject({ owedMinor: 0, settledAt: null });
  });

  it('asks for the whole charge after a won dispute, and for the rest after a partial loss', async () => {
    const won = setup();
    won.stripe.disputes.move(won.stripe.disputes.open(won.intentId), 'won');
    const partlyLost = setup();
    partlyLost.stripe.disputes.move(partlyLost.stripe.disputes.open(partlyLost.intentId, 100_000), 'lost');

    await expect(won.useCase.execute({ ...INPUT, amountMinor: 149_999 })).resolves.toEqual({
      outcome: 'UNDERPAID',
      owedMinor: 150_000,
    });
    await expect(partlyLost.useCase.execute({ ...INPUT, amountMinor: 50_000 })).resolves.toEqual({
      outcome: 'SETTLED',
    });
  });

  it('refuses less than what is owed, naming it, and settles nothing', async () => {
    const { store, stripe, intentId, useCase } = setup();
    stripe.refunds.outOfBand(intentId, 30_000);

    await expect(useCase.execute({ ...INPUT, amountMinor: 119_999 })).resolves.toEqual({
      outcome: 'UNDERPAID',
      owedMinor: 120_000,
    });
    expect(store.refund(ORDER_ID)).toMatchObject({ owedMinor: 120_000, settledAt: null });
  });

  it('records an overpayment as it was made, with a warning', async () => {
    const { store, stripe, intentId, log, useCase } = setup();
    stripe.refunds.outOfBand(intentId, 30_000);

    await expect(useCase.execute(INPUT)).resolves.toEqual({ outcome: 'SETTLED' });
    expect(store.refund(ORDER_ID)).toMatchObject({ owedMinor: 120_000, settledMinor: 150_000 });
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ orderId: ORDER_ID }), expect.any(String));
  });

  it('settles nothing while Stripe cannot say what is owed', async () => {
    const { store, stripe, useCase } = setup();
    stripe.readCharge.mockRejectedValueOnce(new PaymentGatewayError('stripe down'));

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(PaymentGatewayError);
    expect(store.refund(ORDER_ID)?.settledAt).toBeNull();
  });

  it('answers IDEMPOTENT when another admin settled while Stripe was being read', async () => {
    const { store, stripe, useCase } = setup();
    stripe.readCharge.mockImplementationOnce(async () => {
      const row = store.refunds.get(ORDER_ID);
      if (row) store.refunds.set(ORDER_ID, { ...row, settledAt: new Date(), settledBy: '9003' });
      return Promise.resolve({ refunds: [], disputes: [] });
    });

    await expect(useCase.execute(INPUT)).resolves.toEqual({ outcome: 'IDEMPOTENT' });
    expect(store.refund(ORDER_ID)).toMatchObject({ settledBy: '9003' });
  });

  it('decides nothing on a reading that a later one replaced', async () => {
    const { store, useCase } = setup();
    store.chargeReadings.set(PAYMENT_ID, { stage: null, readAt: new Date(Date.now() + 60_000) });

    await expect(useCase.execute(INPUT)).rejects.toThrow(/ask again/);
    expect(store.refund(ORDER_ID)?.settledAt).toBeNull();
  });
});

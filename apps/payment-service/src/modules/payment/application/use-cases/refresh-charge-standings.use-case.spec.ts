import { describe, expect, it, vi } from 'vitest';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { DisputeStage } from '../../domain/charge-standing';
import { PaymentOrderStatus } from '../../domain/payment-order-status';
import { PaymentRefundStatus } from '../../domain/payment-refund-status';
import { PaymentStatus } from '../../domain/payment-status';
import { fakeRefundGateway } from '../../testing/fake-refund-gateway';
import { CHARGE, InMemoryParticipantStore } from '../../testing/in-memory-participant-store';
import { ChargeStandingRecorder } from '../charge-standing-recorder';
import { PaymentGatewayError } from '../ports/payment-gateway.port';
import type { ReconcileSweepLockPort } from '../ports/reconcile-sweep-lock.port';
import { RefreshChargeStandingsUseCase } from './refresh-charge-standings.use-case';

const HOUR_MS = 3_600_000;
const freeLock: ReconcileSweepLockPort = { tryRun: async (work) => ({ ran: true, value: await work() }) };

function setup(lock = freeLock) {
  const store = new InMemoryParticipantStore();
  const stripe = fakeRefundGateway();
  const warn = vi.fn();
  const useCase = new RefreshChargeStandingsUseCase(
    store.txRunner,
    store.headerRepo,
    store.paymentRepo,
    store.refundRepo,
    new ChargeStandingRecorder(stripe.port, store.paymentRepo, store.refundRepo),
    lock,
    fakePinoLogger({ warn }),
  );

  /** A failed refund of the whole charge, last read back `readAgoMs` ago. */
  function owing(orderId: string, stage: DisputeStage | null = null, readAgoMs = 2 * HOUR_MS) {
    const paymentId = `9${orderId}`;
    const intentId = stripe.capture(CHARGE);
    store.seedHeader(orderId, PaymentOrderStatus.REFUND_FAILED);
    store.seedPayment({ id: paymentId, orderId, status: PaymentStatus.SUCCEEDED, intentId });
    store.seedRefund({ orderId, paymentId, status: PaymentRefundStatus.FAILED, owedMinor: CHARGE.amountMinor });
    store.chargeReadings.set(paymentId, { stage, readAt: new Date(Date.now() - readAgoMs) });
    return { intentId, stage: () => store.chargeReadings.get(paymentId)?.stage };
  }
  return { store, stripe, warn, useCase, owing };
}

describe('RefreshChargeStandingsUseCase', () => {
  it('reopens a debt whose dispute ended without its webhook reaching us', async () => {
    const { stripe, useCase, owing } = setup();
    const { intentId, stage } = owing('7001', 'under_review');
    stripe.disputes.move(stripe.disputes.open(intentId), 'won');

    await expect(useCase.execute()).resolves.toEqual({ scanned: 1, errors: 0 });

    expect(stage()).toBeNull();
  });

  it('takes off a debt what went back to the buyer without a webhook', async () => {
    const { store, stripe, useCase, owing } = setup();
    const { intentId } = owing('7001');
    stripe.refunds.outOfBand(intentId, 100_000);

    await useCase.execute();

    expect(store.refund('7001')).toMatchObject({ owedMinor: 50_000 });
  });

  it('leaves a charge read within the hour alone', async () => {
    const { stripe, useCase, owing } = setup();
    owing('7001', null, HOUR_MS / 2);

    await expect(useCase.execute()).resolves.toEqual({ scanned: 0, errors: 0 });
    expect(stripe.readCharge).not.toHaveBeenCalled();
  });

  it('goes on to the next charge when Stripe cannot read one', async () => {
    const { store, stripe, warn, useCase, owing } = setup();
    owing('7001');
    stripe.refunds.outOfBand(owing('7002').intentId);
    stripe.readCharge.mockRejectedValueOnce(new PaymentGatewayError('stripe down'));

    await expect(useCase.execute()).resolves.toEqual({ scanned: 2, errors: 1 });

    expect(store.refund('7002')).toMatchObject({ owedMinor: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('answers null, reading nothing, while another process sweeps', async () => {
    const { stripe, useCase, owing } = setup({ tryRun: () => Promise.resolve({ ran: false }) });
    owing('7001');

    await expect(useCase.execute()).resolves.toBeNull();
    expect(stripe.readCharge).not.toHaveBeenCalled();
  });
});

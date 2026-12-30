import { describe, expect, it, vi } from 'vitest';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { PaymentOrderStatus } from '../../domain/payment-order-status';
import { PaymentRefundStatus } from '../../domain/payment-refund-status';
import { PaymentStatus } from '../../domain/payment-status';
import { fakeRefundGateway } from '../../testing/fake-refund-gateway';
import { CHARGE, InMemoryParticipantStore } from '../../testing/in-memory-participant-store';
import { fakeWebhookEventRepository } from '../../testing/payment-port.doubles';
import { ChargeStandingRecorder } from '../charge-standing-recorder';
import type { ValidEvent } from '../logged-webhook-event';
import { PaymentGatewayError } from '../ports/payment-gateway.port';
import { ProcessDisputeWebhookEventUseCase } from './process-dispute-webhook-event.use-case';
import { WebhookRetryLaterError } from './record-authorization.use-case';

const ORDER_ID = '7001';
const PAYMENT_ID = '8001';

// The body says `won` on purpose: the state must come from Stripe, never from here.
const event = (disputeId: string, type = 'charge.dispute.updated', nth = 1): ValidEvent => ({
  kind: 'valid',
  providerEventId: `evt_${disputeId}_${type}_${nth}`,
  type,
  payload: { data: { object: { id: disputeId, status: 'won', amount: 1 } } },
});

function setup(header: PaymentOrderStatus = PaymentOrderStatus.CAPTURED) {
  const store = new InMemoryParticipantStore();
  const stripe = fakeRefundGateway();
  const intentId = stripe.capture(CHARGE);
  store.seedHeader(ORDER_ID, header);
  store.seedPayment({ id: PAYMENT_ID, orderId: ORDER_ID, status: PaymentStatus.SUCCEEDED, intentId });
  const webhookEvents = fakeWebhookEventRepository();
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const useCase = new ProcessDisputeWebhookEventUseCase(
    store.txRunner,
    store.headerRepo,
    store.paymentRepo,
    store.refundRepo,
    webhookEvents,
    stripe.port,
    store.idGenerator,
    new ChargeStandingRecorder(stripe.port, store.paymentRepo, store.refundRepo),
    fakePinoLogger(log),
  );
  const stage = () => store.chargeReadings.get(PAYMENT_ID)?.stage;
  return { store, stripe, intentId, webhookEvents, log, useCase, stage };
}

function owing() {
  const context = setup(PaymentOrderStatus.REFUND_FAILED);
  context.store.seedRefund({ orderId: ORDER_ID, paymentId: PAYMENT_ID, status: PaymentRefundStatus.FAILED });
  return { ...context, owed: () => context.store.refund(ORDER_ID)?.owedMinor };
}

describe('ProcessDisputeWebhookEventUseCase', () => {
  it('ignores every event that is not about a dispute', async () => {
    const { useCase } = setup();

    await expect(useCase.execute(event('du_1', 'charge.refunded'))).resolves.toBeNull();
    await expect(useCase.execute(event('du_1', 'refund.updated'))).resolves.toBeNull();
  });

  it('records a dispute of a captured order from what Stripe holds, moving neither header nor refund', async () => {
    const { store, stripe, intentId, webhookEvents, log, useCase, stage } = setup();
    const disputeId = stripe.disputes.open(intentId);

    await expect(useCase.execute(event(disputeId, 'charge.dispute.created'))).resolves.toEqual({
      path: 'dispute',
      outcome: 'processed',
      orderId: ORDER_ID,
      disputeId,
      providerEventId: `evt_${disputeId}_charge.dispute.created_1`,
      eventType: 'charge.dispute.created',
    });

    expect(stage()).toBe('needs_response');
    expect(store.header(ORDER_ID)?.status).toBe(PaymentOrderStatus.CAPTURED);
    expect(store.refund(ORDER_ID)).toBeUndefined();
    expect(webhookEvents.markProcessed).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: ORDER_ID, disputeId, status: 'needs_response' }),
      'the bank disputes a charge',
    );
  });

  it('stops waiting on the shop once it answered, and closes with the dispute', async () => {
    const { stripe, intentId, log, useCase, stage } = setup();
    const disputeId = stripe.disputes.open(intentId);
    await useCase.execute(event(disputeId, 'charge.dispute.created'));

    stripe.disputes.move(disputeId, 'under_review');
    await useCase.execute(event(disputeId));
    expect(stage()).toBe('under_review');

    stripe.disputes.move(disputeId, 'won');
    await useCase.execute(event(disputeId, 'charge.dispute.closed'));
    expect(stage()).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: ORDER_ID, status: 'won' }),
      'dispute of a charge closed',
    );
  });

  it('records the closed state when `closed` arrives before `created`', async () => {
    const { stripe, intentId, useCase, stage } = setup();
    const disputeId = stripe.disputes.open(intentId);
    stripe.disputes.move(disputeId, 'lost');

    await useCase.execute(event(disputeId, 'charge.dispute.closed'));
    await useCase.execute(event(disputeId, 'charge.dispute.created'));

    expect(stage()).toBeNull();
  });

  it.each([
    ['won', undefined, 150_000],
    ['lost', undefined, 0],
    ['lost', 100_000, 50_000],
  ])('leaves owed what a dispute %s (amount %s) did not return: %d', async (status, amountMinor, left) => {
    const { stripe, intentId, useCase, owed } = owing();
    const disputeId = stripe.disputes.open(intentId, amountMinor);
    stripe.disputes.move(disputeId, status);

    await useCase.execute(event(disputeId, 'charge.dispute.closed'));

    expect(owed()).toBe(left);
  });

  it('lets a slow read lose to one that began later, and has Stripe deliver the event again', async () => {
    const { store, stripe, intentId, webhookEvents, useCase, stage } = setup();
    const disputeId = stripe.disputes.open(intentId);
    const readAt = new Date(Date.now() + 60_000);
    store.chargeReadings.set(PAYMENT_ID, { stage: null, readAt });

    await expect(useCase.execute(event(disputeId))).rejects.toBeInstanceOf(WebhookRetryLaterError);
    expect(stage()).toBeNull();
    expect(webhookEvents.markSkipped).not.toHaveBeenCalled();
    expect(webhookEvents.markProcessed).not.toHaveBeenCalled();
  });

  it('applies a redelivered event once', async () => {
    const { stripe, intentId, useCase } = setup();
    const disputeId = stripe.disputes.open(intentId);

    await useCase.execute(event(disputeId));

    await expect(useCase.execute(event(disputeId))).resolves.toMatchObject({ outcome: 'duplicate' });
  });

  it('skips a dispute of a charge no attempt here made, loudly', async () => {
    const { stripe, log, useCase } = setup();
    const disputeId = stripe.disputes.open(stripe.capture(CHARGE));

    await expect(useCase.execute(event(disputeId))).resolves.toMatchObject({
      outcome: 'skipped',
      reason: 'unknown_intent',
      orderId: null,
    });
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it.each([{}, { id: 7 }, { id: 'ch_1' }])('skips a body that names no dispute (%j)', async (object) => {
    const { stripe, useCase } = setup();

    await expect(useCase.execute({ ...event('du_1'), payload: { data: { object } } })).resolves.toMatchObject({
      outcome: 'skipped',
      reason: 'no_dispute_id',
    });
    expect(stripe.retrieveDispute).not.toHaveBeenCalled();
  });

  it.each(['retrieveDispute', 'readCharge'] as const)(
    'logs nothing when Stripe fails %s, so Stripe redelivers',
    async (call) => {
      const { stripe, intentId, webhookEvents, useCase, stage } = setup();
      const disputeId = stripe.disputes.open(intentId);
      stripe[call].mockRejectedValueOnce(new PaymentGatewayError('stripe down'));

      await expect(useCase.execute(event(disputeId))).rejects.toBeInstanceOf(PaymentGatewayError);
      expect(webhookEvents.insertIfNew).not.toHaveBeenCalled();
      expect(stage()).toBeUndefined();
    },
  );
});

import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { DrizzleTx } from '../../../../database';
import type { ChargeStanding } from '../../domain/charge-standing';
import { ChargeStandingRecorder } from '../charge-standing-recorder';
import { applyLoggedEvent, type ValidEvent } from '../logged-webhook-event';
import { isDisputeEvent, readDisputeEvent } from '../mappers/read-dispute-event';
import { ID_GENERATOR, type IdGeneratorPort, mintOne } from '../ports/id-generator.port';
import { PAYMENT_GATEWAY, type PaymentGatewayPort } from '../ports/payment-gateway.port';
import { PAYMENT_ORDER_REPOSITORY, type PaymentOrderRepositoryPort } from '../ports/payment-order-repository.port';
import { PAYMENT_REFUND_REPOSITORY, type PaymentRefundRepositoryPort } from '../ports/payment-refund-repository.port';
import { PAYMENT_REPOSITORY, type PaymentRepositoryPort } from '../ports/payment-repository.port';
import { TRANSACTION_RUNNER, type TransactionRunnerPort } from '../ports/transaction-runner.port';
import { WEBHOOK_EVENT_REPOSITORY, type WebhookEventRepositoryPort } from '../ports/webhook-event-repository.port';
import { WebhookRetryLaterError } from './record-authorization.use-case';

const LOG_CONTEXT = 'ProcessDisputeWebhookEvent';

export type DisputeWebhookSkip = 'no_dispute_id' | 'unknown_intent';

export interface DisputeWebhookResult {
  path: 'dispute';
  outcome: 'duplicate' | 'skipped' | 'processed';
  reason?: DisputeWebhookSkip;
  orderId: string | null;
  disputeId: string | null;
  providerEventId: string;
  eventType: string;
}

type Skipped = { outcome: 'skipped'; reason: DisputeWebhookSkip };
type Applied = { outcome: 'processed'; standing: ChargeStanding } | Skipped;

/**
 * `charge.dispute.*` events. The event only says which charge to read: every dispute and refund of it
 * is read back from Stripe, so events arriving out of order all record the same, current state. The
 * shop never answers a dispute itself, and the order and its header do not move.
 */
@Injectable()
export class ProcessDisputeWebhookEventUseCase {
  constructor(
    @Inject(TRANSACTION_RUNNER) private readonly transactionRunner: TransactionRunnerPort,
    @Inject(PAYMENT_ORDER_REPOSITORY) private readonly headers: PaymentOrderRepositoryPort,
    @Inject(PAYMENT_REPOSITORY) private readonly payments: PaymentRepositoryPort,
    @Inject(PAYMENT_REFUND_REPOSITORY) private readonly refunds: PaymentRefundRepositoryPort,
    @Inject(WEBHOOK_EVENT_REPOSITORY) private readonly webhookEvents: WebhookEventRepositoryPort,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGatewayPort,
    @Inject(ID_GENERATOR) private readonly idGenerator: IdGeneratorPort,
    private readonly standings: ChargeStandingRecorder,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  /** Null when the event is not about a dispute. */
  async execute(event: ValidEvent): Promise<DisputeWebhookResult | null> {
    if (!isDisputeEvent(event.type)) return null;
    const delivery = { path: 'dispute', providerEventId: event.providerEventId, eventType: event.type } as const;

    const { disputeId } = readDisputeEvent(event.payload);
    if (!disputeId) {
      this.logger.warn(delivery, 'dispute event names no dispute');
      return { ...delivery, orderId: null, disputeId: null, ...(await this.skipped(event, 'no_dispute_id')) };
    }

    // A failure in either read leaves no webhook_events row, so Stripe's redelivery gets a clean run.
    const dispute = await this.gateway.retrieveDispute(disputeId);
    const payment = dispute.intentId ? await this.payments.findByProviderIntentId(dispute.intentId) : null;
    if (!payment) {
      this.logger.error({ disputeId, intentId: dispute.intentId }, 'dispute of a charge no attempt here made');
      return { ...delivery, orderId: null, disputeId, ...(await this.skipped(event, 'unknown_intent')) };
    }

    const { orderId } = payment;
    const reading = await this.standings.read(payment);
    const eventId = await mintOne(this.idGenerator);
    const applied = await this.logged(event, eventId, async (tx) => {
      await this.headers.findForUpdate(tx, orderId);
      const refund = await this.refunds.findByOrderId(orderId, tx);
      const standing = await this.standings.record(tx, payment, refund, reading);
      if (!standing) throw new WebhookRetryLaterError(`charge of order ${orderId} was read again meanwhile`);
      return { outcome: 'processed', standing };
    });

    const located = { ...delivery, orderId, disputeId };
    if (applied.outcome !== 'processed') return { ...located, ...applied };
    const { status, amountMinor } = dispute;
    const context = { orderId, paymentId: payment.id, disputeId, status, amountMinor, ...applied.standing };
    if (applied.standing.disputeStage) this.logger.error(context, 'the bank disputes a charge');
    else this.logger.warn(context, 'dispute of a charge closed');
    return { ...located, outcome: 'processed' };
  }

  private async skipped(
    event: ValidEvent,
    reason: DisputeWebhookSkip,
  ): Promise<Pick<DisputeWebhookResult, 'outcome' | 'reason'>> {
    const eventId = await mintOne(this.idGenerator);
    return this.logged<Skipped>(event, eventId, () => Promise.resolve({ outcome: 'skipped', reason }));
  }

  private logged<T extends Applied = Applied>(
    event: ValidEvent,
    eventId: string,
    apply: (tx: DrizzleTx) => Promise<T>,
  ): Promise<T | { outcome: 'duplicate' }> {
    const { transactionRunner, webhookEvents } = this;
    const { provider } = this.gateway;
    return applyLoggedEvent({ transactionRunner, webhookEvents, provider }, event, eventId, apply);
  }
}

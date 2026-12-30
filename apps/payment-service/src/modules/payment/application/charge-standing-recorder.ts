import { Inject, Injectable } from '@nestjs/common';
import type { DrizzleTx } from '../../../database';
import { chargeStanding, type ChargeStanding, type ReportedCharge } from '../domain/charge-standing';
import type { Payment } from '../domain/payment.entity';
import { PaymentRefundStatus } from '../domain/payment-refund-status';
import { PAYMENT_GATEWAY, type PaymentGatewayPort } from './ports/payment-gateway.port';
import {
  PAYMENT_REFUND_REPOSITORY,
  type PaymentRefund,
  type PaymentRefundRepositoryPort,
} from './ports/payment-refund-repository.port';
import { PAYMENT_REPOSITORY, type PaymentRepositoryPort } from './ports/payment-repository.port';

export interface ChargeReading {
  /** Taken before Stripe was asked: whatever changed after it, a later reading reports. */
  readAt: Date;
  charge: ReportedCharge;
}

/** What the shop owes on a charge, always worked out from what Stripe holds now, never from a webhook body. */
@Injectable()
export class ChargeStandingRecorder {
  constructor(
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGatewayPort,
    @Inject(PAYMENT_REPOSITORY) private readonly payments: PaymentRepositoryPort,
    @Inject(PAYMENT_REFUND_REPOSITORY) private readonly refunds: PaymentRefundRepositoryPort,
  ) {}

  /** Network I/O: never inside a transaction. */
  async read(payment: Payment): Promise<ChargeReading> {
    if (!payment.providerIntentId) throw new Error(`payment ${payment.id} has no intent to read back`);
    const readAt = new Date();
    return { readAt, charge: await this.gateway.readCharge(payment.providerIntentId) };
  }

  /**
   * Call with the header locked and `refund` read under it. Null when a later reading is already
   * recorded, so this one must decide nothing.
   */
  async record(
    tx: DrizzleTx,
    payment: Payment,
    refund: PaymentRefund | null,
    { readAt, charge }: ChargeReading,
  ): Promise<ChargeStanding | null> {
    const { amountMinor, currency } = payment;
    const standing = chargeStanding({ amountMinor, currency, refundFailure: refund?.failureReason ?? null }, charge);
    const recorded = await this.payments.recordDisputeStage(tx, payment.id as string, {
      stage: standing.disputeStage,
      readAt,
    });
    if (!recorded) return null;
    if (refund?.status === PaymentRefundStatus.FAILED && refund.settledAt === null) {
      await this.refunds.recordOwed(tx, refund.id, standing.owedMinor);
    }
    return standing;
  }
}

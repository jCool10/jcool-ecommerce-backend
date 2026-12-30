import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { DrizzleTx } from '../../../../database';
import { PaymentRefundStatus } from '../../domain/payment-refund-status';
import type { Payment } from '../../domain/payment.entity';
import { type ChargeReading, ChargeStandingRecorder } from '../charge-standing-recorder';
import { PAYMENT_ORDER_REPOSITORY, type PaymentOrderRepositoryPort } from '../ports/payment-order-repository.port';
import {
  PAYMENT_REFUND_REPOSITORY,
  type PaymentRefund,
  type PaymentRefundRepositoryPort,
} from '../ports/payment-refund-repository.port';
import { PAYMENT_REPOSITORY, type PaymentRepositoryPort } from '../ports/payment-repository.port';
import { TRANSACTION_RUNNER, type TransactionRunnerPort } from '../ports/transaction-runner.port';
import type { SettleRefundInput, SettleRefundResult } from '../public/payment-participant.port';

const LOG_CONTEXT = 'SettleFailedRefund';

/**
 * Records that an admin paid a buyer back outside Stripe, after Stripe failed the refund. It moves no
 * money. What is owed is read from Stripe on every call, because a dispute or a dashboard refund may
 * have returned the money since, with or without a webhook to say so.
 */
@Injectable()
export class SettleFailedRefundUseCase {
  constructor(
    @Inject(TRANSACTION_RUNNER) private readonly transactionRunner: TransactionRunnerPort,
    @Inject(PAYMENT_ORDER_REPOSITORY) private readonly headers: PaymentOrderRepositoryPort,
    @Inject(PAYMENT_REPOSITORY) private readonly payments: PaymentRepositoryPort,
    @Inject(PAYMENT_REFUND_REPOSITORY) private readonly refunds: PaymentRefundRepositoryPort,
    private readonly standings: ChargeStandingRecorder,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  async execute(input: SettleRefundInput): Promise<SettleRefundResult> {
    const { orderId } = input;
    const answered = this.answerWithoutStripe(await this.refunds.findByOrderId(orderId), input);
    if (answered) return answered;

    const payment = await this.payments.findSucceededByOrderId(orderId);
    if (!payment) throw new Error(`order ${orderId} has a failed refund but no captured payment`);
    const reading = await this.standings.read(payment);
    return this.transactionRunner.run((tx) => this.settle(tx, input, payment, reading));
  }

  private async settle(
    tx: DrizzleTx,
    input: SettleRefundInput,
    payment: Payment,
    reading: ChargeReading,
  ): Promise<SettleRefundResult> {
    const { orderId, settledBy, amountMinor, note } = input;
    await this.headers.findForUpdate(tx, orderId);
    const refund = await this.refunds.findByOrderId(orderId, tx);
    const answered = this.answerWithoutStripe(refund, input);
    if (answered) return answered;

    const { id } = refund as PaymentRefund;
    const standing = await this.standings.record(tx, payment, refund, reading);
    if (!standing) throw new Error(`charge of order ${orderId} was read again meanwhile; ask again`);
    if (standing.disputeStage) return { outcome: 'DISPUTED' };
    const { owedMinor } = standing;
    if (owedMinor === 0) return { outcome: 'NOT_OWED' };
    if (amountMinor < owedMinor) return { outcome: 'UNDERPAID', owedMinor };

    const settled = await this.refunds.settle(tx, id, { settledBy, settledMinor: amountMinor, settlementNote: note });
    if (!settled) throw new Error(`refund row of order ${orderId} moved under its header lock`);
    // Never the note: an admin may write a name or an account number in it.
    const audit = { orderId, settledBy, owedMinor, settledMinor: amountMinor };
    if (amountMinor > owedMinor) this.logger.warn(audit, 'refund settled by hand for more than was owed');
    else this.logger.info(audit, 'refund settled by hand');
    return { outcome: 'SETTLED' };
  }

  private answerWithoutStripe(
    refund: PaymentRefund | null,
    { settledBy, amountMinor }: SettleRefundInput,
  ): SettleRefundResult | null {
    if (refund?.status !== PaymentRefundStatus.FAILED) return { outcome: 'NOT_OWED' };
    if (refund.settledAt === null) return null;
    if (refund.settledBy !== settledBy || refund.settledMinor !== amountMinor) {
      // A retry repeats what was recorded; this may be a second person who paid the same buyer.
      const recorded = { settledBy: refund.settledBy, settledMinor: refund.settledMinor };
      this.logger.warn(
        { orderId: refund.orderId, settledBy, amountMinor, recorded },
        'a refund already settled by hand was reported paid again, differently',
      );
    }
    return { outcome: 'IDEMPOTENT' };
  }
}

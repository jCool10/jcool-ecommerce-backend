import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import type { Payment } from '../../domain/payment.entity';
import { ChargeStandingRecorder } from '../charge-standing-recorder';
import { PAYMENT_ORDER_REPOSITORY, type PaymentOrderRepositoryPort } from '../ports/payment-order-repository.port';
import { PAYMENT_REFUND_REPOSITORY, type PaymentRefundRepositoryPort } from '../ports/payment-refund-repository.port';
import { PAYMENT_REPOSITORY, type PaymentRepositoryPort } from '../ports/payment-repository.port';
import { RECONCILE_SWEEP_LOCK, type ReconcileSweepLockPort } from '../ports/reconcile-sweep-lock.port';
import { TRANSACTION_RUNNER, type TransactionRunnerPort } from '../ports/transaction-runner.port';

const LOG_CONTEXT = 'RefreshChargeStandings';
const REREAD_AFTER_MS = 60 * 60 * 1_000;
const BATCH_SIZE = 20;

export interface RefreshStandingsSummary {
  scanned: number;
  errors: number;
}

/**
 * Reads back from Stripe every charge with an open dispute or an unpaid debt, about once an hour. The
 * alerts on both read these rows, so without it one lost webhook would hide a debt behind a dispute
 * that ended, or keep paging for one.
 */
@Injectable()
export class RefreshChargeStandingsUseCase {
  constructor(
    @Inject(TRANSACTION_RUNNER) private readonly transactionRunner: TransactionRunnerPort,
    @Inject(PAYMENT_ORDER_REPOSITORY) private readonly headers: PaymentOrderRepositoryPort,
    @Inject(PAYMENT_REPOSITORY) private readonly payments: PaymentRepositoryPort,
    @Inject(PAYMENT_REFUND_REPOSITORY) private readonly refunds: PaymentRefundRepositoryPort,
    private readonly standings: ChargeStandingRecorder,
    @Inject(RECONCILE_SWEEP_LOCK) private readonly lock: ReconcileSweepLockPort,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  /** Null when another process is sweeping. */
  async execute(): Promise<RefreshStandingsSummary | null> {
    const run = await this.lock.tryRun(() => this.sweep());
    return run.ran ? run.value : null;
  }

  private async sweep(): Promise<RefreshStandingsSummary> {
    const readBefore = new Date(Date.now() - REREAD_AFTER_MS);
    const charges = await this.payments.findChargesToReread({ readBefore, limit: BATCH_SIZE });
    let errors = 0;
    for (const payment of charges) {
      try {
        await this.refresh(payment);
      } catch (error) {
        errors++;
        const { orderId, id } = payment;
        this.logger.warn({ orderId, paymentId: id, err: toError(error) }, 'could not read a charge back from Stripe');
      }
    }
    return { scanned: charges.length, errors };
  }

  private async refresh(payment: Payment): Promise<void> {
    const reading = await this.standings.read(payment);
    await this.transactionRunner.run(async (tx) => {
      await this.headers.findForUpdate(tx, payment.orderId);
      const refund = await this.refunds.findByOrderId(payment.orderId, tx);
      await this.standings.record(tx, payment, refund, reading);
    });
  }
}

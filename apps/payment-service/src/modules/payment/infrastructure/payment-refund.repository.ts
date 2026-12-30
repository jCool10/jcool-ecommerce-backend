import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB, type DrizzleTx } from '../../../database';
import { PaymentRefundStatus } from '../domain/payment-refund-status';
import type {
  NewPaymentRefund,
  PaymentRefund,
  PaymentRefundPatch,
  PaymentRefundRepositoryPort,
  RefundSettledByHand,
} from '../application/ports/payment-refund-repository.port';
import { paymentRefunds } from './schema/payment.schema';

const COLUMNS = {
  id: paymentRefunds.id,
  orderId: paymentRefunds.orderId,
  paymentId: paymentRefunds.paymentId,
  providerRefundId: paymentRefunds.providerRefundId,
  coveredRefundIds: paymentRefunds.coveredRefundIds,
  requestedBy: paymentRefunds.requestedBy,
  amountMinor: paymentRefunds.amountMinor,
  currency: paymentRefunds.currency,
  status: paymentRefunds.status,
  failureReason: paymentRefunds.failureReason,
  owedMinor: paymentRefunds.owedMinor,
  settledAt: paymentRefunds.settledAt,
  settledBy: paymentRefunds.settledBy,
  settledMinor: paymentRefunds.settledMinor,
};

@Injectable()
export class DrizzlePaymentRefundRepository implements PaymentRefundRepositoryPort {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async insert(tx: DrizzleTx, refund: NewPaymentRefund): Promise<boolean> {
    const inserted = await tx
      .insert(paymentRefunds)
      .values(refund)
      .onConflictDoNothing({ target: paymentRefunds.orderId })
      .returning({ id: paymentRefunds.id });
    return inserted.length === 1;
  }

  async findByOrderId(orderId: string, tx?: DrizzleTx): Promise<PaymentRefund | null> {
    const [row] = await (tx ?? this.db).select(COLUMNS).from(paymentRefunds).where(eq(paymentRefunds.orderId, orderId));
    return row ?? null;
  }

  async findByProviderRefundId(providerRefundId: string, tx?: DrizzleTx): Promise<PaymentRefund | null> {
    const [row] = await (tx ?? this.db)
      .select(COLUMNS)
      .from(paymentRefunds)
      .where(eq(paymentRefunds.providerRefundId, providerRefundId));
    return row ?? null;
  }

  async update(
    tx: DrizzleTx,
    id: string,
    patch: PaymentRefundPatch,
    expectedStatus: PaymentRefundStatus,
  ): Promise<boolean> {
    const updated = await tx
      .update(paymentRefunds)
      .set(patch)
      .where(and(eq(paymentRefunds.id, id), eq(paymentRefunds.status, expectedStatus)))
      .returning({ id: paymentRefunds.id });
    return updated.length === 1;
  }

  async recordOwed(tx: DrizzleTx, id: string, owedMinor: number): Promise<void> {
    await tx.update(paymentRefunds).set({ owedMinor }).where(unsettled(id));
  }

  async settle(tx: DrizzleTx, id: string, settlement: RefundSettledByHand): Promise<boolean> {
    try {
      const settled = await tx
        .update(paymentRefunds)
        .set({ ...settlement, settledAt: sql`now()` })
        .where(unsettled(id))
        .returning({ id: paymentRefunds.id });
      return settled.length === 1;
    } catch (error) {
      // Replaced, not wrapped: drizzle's error carries the bound values and Postgres's the failing
      // row, so either would put the admin's note in the logs.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`the database did not record the settlement of refund ${id}: ${refusalOf(error)}`);
    }
  }
}

function refusalOf(error: unknown): string {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
    const { code, constraint, cause } = current as Error & { code?: string; constraint?: string };
    if (code) return constraint ? `${code} ${constraint}` : code;
    current = cause;
  }
  return 'no error code';
}

const failedAndUnsettled = () =>
  and(eq(paymentRefunds.status, PaymentRefundStatus.FAILED), isNull(paymentRefunds.settledAt));

const unsettled = (id: string) => and(eq(paymentRefunds.id, id), failedAndUnsettled());

/** A debt not read back from Stripe yet counts as owing all of it. */
export const refundStillOwed = () =>
  and(failedAndUnsettled(), sql`coalesce(${paymentRefunds.owedMinor}, ${paymentRefunds.amountMinor}) > 0`);

import { and, count, eq, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import { databaseGaugeProviders } from '@jcool/platform/metrics';
import type { DrizzleDB } from '../../../database';
import { DISPUTE_STAGES_THAT_END } from '../domain/charge-standing';
import { PaymentRefundStatus } from '../domain/payment-refund-status';
import { refundStillOwed } from './payment-refund.repository';
import { paymentRefunds, payments } from './schema/payment.schema';

export const PAYMENT_REFUND_OWED_OLDEST_SECONDS = 'payment_refund_owed_oldest_seconds';
export const PAYMENT_REFUND_PENDING_OLDEST_SECONDS = 'payment_refund_pending_oldest_seconds';
export const PAYMENT_DISPUTES_OPEN = 'payment_disputes_open';
export const PAYMENT_DISPUTES_AWAITING_RESPONSE = 'payment_disputes_awaiting_response';

export const REFUND_DEBT_COLLECTOR_PROVIDERS = [
  ...databaseGaugeProviders<DrizzleDB>({
    name: PAYMENT_REFUND_OWED_OLDEST_SECONDS,
    help: 'Seconds since the oldest refund that Stripe failed and nobody has paid back yet was asked for (0 when none). A charge under a dispute the shop or the bank has yet to answer is left out: payment_disputes_open has it.',
    collector: 'refund-owed',
    async read(db) {
      const [row] = await db
        .select({
          oldestSeconds: sql<string>`coalesce(extract(epoch from now() - min(${paymentRefunds.createdAt})), 0)`,
        })
        .from(paymentRefunds)
        .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
        .where(
          and(
            refundStillOwed(),
            or(isNull(payments.disputeStage), notInArray(payments.disputeStage, [...DISPUTE_STAGES_THAT_END])),
          ),
        );
      return Number(row.oldestSeconds);
    },
  }),
  ...databaseGaugeProviders<DrizzleDB>({
    name: PAYMENT_REFUND_PENDING_OLDEST_SECONDS,
    help: 'Seconds since the oldest refund that has neither succeeded nor failed was asked for (0 when none).',
    collector: 'refund-pending',
    async read(db) {
      const [row] = await db
        .select({
          oldestSeconds: sql<string>`coalesce(extract(epoch from now() - min(${paymentRefunds.createdAt})), 0)`,
        })
        .from(paymentRefunds)
        .where(eq(paymentRefunds.status, PaymentRefundStatus.PENDING));
      return Number(row.oldestSeconds);
    },
  }),
  ...databaseGaugeProviders<DrizzleDB>({
    name: PAYMENT_DISPUTES_OPEN,
    help: 'Charges under a bank dispute nobody has won or lost yet, as last read from Stripe.',
    collector: 'disputes-open',
    async read(db) {
      const [row] = await db.select({ open: count() }).from(payments).where(isNotNull(payments.disputeStage));
      return row.open;
    },
  }),
  ...databaseGaugeProviders<DrizzleDB>({
    name: PAYMENT_DISPUTES_AWAITING_RESPONSE,
    help: 'The part of payment_disputes_open that Stripe waits for the shop to answer, by a deadline it sets.',
    collector: 'disputes-awaiting-response',
    async read(db) {
      const [row] = await db
        .select({ awaiting: count() })
        .from(payments)
        .where(eq(payments.disputeStage, 'needs_response'));
      return row.awaiting;
    },
  }),
];

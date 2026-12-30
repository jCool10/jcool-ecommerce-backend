import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { routableIdCheck, snowflakeId } from '@jcool/platform/database';
import type { DisputeStage } from '../../domain/charge-standing';

// Infrastructure only, never imported by domain. No cross-context FK: order_id → orders stays an
// app-layer boundary (Payment reads the order through a port, never its table), matching
// inventory.reservations.order_id.

export const paymentStatus = pgEnum('payment_status', [
  'PENDING',
  'SUCCEEDED',
  'FAILED',
  'EXPIRED',
  'AUTHORIZED',
  'VOIDED',
]);
export const webhookStatus = pgEnum('webhook_status', ['RECEIVED', 'PROCESSED', 'SKIPPED', 'FAILED']);
// Appended, never inserted: drizzle-kit then emits a plain ADD VALUE. Migrations run in one
// transaction and Postgres refuses a value added in it, so no CHECK, default or partial index may
// name the refund values in the migration that adds them.
export const paymentOrderStatus = pgEnum('payment_order_status', [
  'OPEN',
  'AUTHORIZED',
  'CAPTURED',
  'CANCELLED',
  'FENCED',
  'REFUNDING',
  'REFUNDED',
  'REFUND_FAILED',
]);
export const refundStatus = pgEnum('refund_status', ['PENDING', 'SUCCEEDED', 'FAILED']);

// No default: the id is minted by the id service, not the database.
const id = () => snowflakeId('id').primaryKey();

const stamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

// amount_minor is snapshotted from the order total at session creation; the payment never re-reads a
// live price.
export const payments = pgTable(
  'payments',
  {
    id: id(),
    orderId: snowflakeId('order_id').notNull(),
    // Text, not an enum: a row records which gateway actually took the money, and old rows must stay
    // readable after the app stops offering that gateway — which a pgEnum could not do without
    // rewriting history.
    provider: text('provider').notNull(),
    providerSessionId: text('provider_session_id').notNull(),
    providerIntentId: text('provider_intent_id'), // filled from the webhook / reconcile later
    // Matches orders.total_amount, which /pay copies here verbatim.
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    currency: text('currency').notNull(),
    status: paymentStatus('status').notNull().default('PENDING'),
    stripeKeyGen: integer('stripe_key_gen').notNull().default(0),
    // Null while the bank disputes nothing. Text, as the values are the shop's reading, not Stripe's.
    disputeStage: text('dispute_stage').$type<DisputeStage>(),
    // When the Stripe read behind dispute_stage and the refund's owed_minor began. Two webhooks read
    // Stripe at once and may write in the other order; only a later read may overwrite.
    chargeReadAt: timestamp('charge_read_at', { withTimezone: true }),
    ...stamps,
  },
  (t) => [
    check('ck_payments_dispute_stage', sql`${t.disputeStage} in ('needs_response', 'under_review', 'unclear')`),
    index('idx_payments_dispute_open')
      .on(t.disputeStage)
      .where(sql`${t.disputeStage} is not null`),
    routableIdCheck('ck_payments_id_routable', t.id),
    routableIdCheck('ck_payments_order_id_routable', t.orderId),
    index('idx_payments_order').on(t.orderId),
    // Webhook, capture and cancel resolve a payment by the gateway's session id. Not unique: nothing
    // in the model forbids two rows sharing one, and the lookup takes whichever the query returns.
    index('idx_payments_provider_session').on(t.providerSessionId),
    // Every refund webhook finds its order through the charge's intent.
    index('idx_payments_provider_intent').on(t.providerIntentId),
    // At most one live payment per order — the DB backstop for "never double-charge". Partial so a
    // FAILED/EXPIRED attempt never blocks a legitimate retry. The app pre-checks too; this closes the
    // concurrent-double-submit race the check cannot. Written against the old enum values so the
    // migration that adds AUTHORIZED/VOIDED can rebuild it in the same transaction.
    uniqueIndex('uq_payments_one_active_per_order')
      .on(t.orderId)
      .where(sql`${t.status} not in ('FAILED', 'EXPIRED')`),
    index('idx_payments_status_updated_at').on(t.status, t.updatedAt),
  ],
);

// One row per order on the participant path: the fence every open/capture/cancel locks first.
export const paymentOrders = pgTable(
  'payment_orders',
  {
    orderId: snowflakeId('order_id').primaryKey(),
    status: paymentOrderStatus('status').notNull(),
    // Locked in by the first open; null only on a header a cancel fenced before any open.
    amountMinor: bigint('amount_minor', { mode: 'number' }),
    currency: text('currency'),
    // Set once, together with the only `payment.authorized` the order ever emits.
    authorizedAt: timestamp('authorized_at', { withTimezone: true }),
    ...stamps,
  },
  (t) => [
    routableIdCheck('ck_payment_orders_order_id_routable', t.orderId),
    check(
      'ck_payment_orders_amount_when_not_fenced',
      sql`${t.status} = 'FENCED' or (${t.amountMinor} is not null and ${t.currency} is not null)`,
    ),
  ],
);

// The refund of an order's captured attempt. One per order: the unique order_id is the database's
// "never refund twice", and dropping it is the whole schema change partial refunds would need.
export const paymentRefunds = pgTable(
  'payment_refunds',
  {
    id: id(),
    orderId: snowflakeId('order_id').notNull(),
    paymentId: snowflakeId('payment_id')
      .notNull()
      .references(() => payments.id),
    providerRefundId: text('provider_refund_id'),
    // Set instead of provider_refund_id when refunds made elsewhere together cover the charge, so a
    // later failure of any one of them is still bound to the order.
    coveredRefundIds: text('covered_refund_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    requestedBy: snowflakeId('requested_by').notNull(),
    // Always the captured attempt's amount and currency, never a caller's.
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    currency: text('currency').notNull(),
    status: refundStatus('status').notNull().default('PENDING'),
    // Stripe's failure reason or refusal code.
    failureReason: text('failure_reason'),
    // What the shop still has of the buyer's money, as Stripe last told it. Null until a failed refund
    // was read back, which counts as owing all of it.
    owedMinor: bigint('owed_minor', { mode: 'number' }),
    // An admin paid the buyer back outside Stripe. Written once, all four together.
    settledAt: timestamp('settled_at', { withTimezone: true }),
    settledBy: snowflakeId('settled_by'),
    settledMinor: bigint('settled_minor', { mode: 'number' }),
    settlementNote: text('settlement_note'),
    ...stamps,
  },
  (t) => [
    routableIdCheck('ck_payment_refunds_settled_by_routable', t.settledBy),
    check(
      'ck_payment_refunds_owed',
      sql`${t.owedMinor} is null or (${t.status} = 'FAILED' and ${t.owedMinor} between 0 and ${t.amountMinor})`,
    ),
    check(
      'ck_payment_refunds_settlement',
      sql`num_nonnulls(${t.settledAt}, ${t.settledBy}, ${t.settledMinor}, ${t.settlementNote}) = 0 or (num_nonnulls(${t.settledAt}, ${t.settledBy}, ${t.settledMinor}, ${t.settlementNote}) = 4 and ${t.status} = 'FAILED' and ${t.settledMinor} > 0)`,
    ),
    index('idx_payment_refunds_unsettled')
      .on(t.createdAt)
      .where(sql`${t.status} = 'FAILED' and ${t.settledAt} is null`),
    routableIdCheck('ck_payment_refunds_id_routable', t.id),
    routableIdCheck('ck_payment_refunds_order_id_routable', t.orderId),
    routableIdCheck('ck_payment_refunds_requested_by_routable', t.requestedBy),
    check('ck_payment_refunds_amount_positive', sql`${t.amountMinor} > 0`),
    uniqueIndex('uq_payment_refunds_order').on(t.orderId),
    uniqueIndex('uq_payment_refunds_provider_refund').on(t.providerRefundId),
  ],
);

// Append-only. The UNIQUE(provider, provider_event_id) is the idempotency backstop: a duplicate
// delivery loses the INSERT race instead of double-applying.
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: id(),
    provider: text('provider').notNull(),
    providerEventId: text('provider_event_id').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    status: webhookStatus('status').notNull().default('RECEIVED'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    routableIdCheck('ck_webhook_events_id_routable', t.id),
    uniqueIndex('uq_webhook_provider_event').on(t.provider, t.providerEventId),
    // The retention sweep's predicate. The unique index above is on the identity pair, which says
    // nothing about age, so without this the sweep would scan every event ever received.
    index('idx_webhook_events_received').on(t.receivedAt),
  ],
);

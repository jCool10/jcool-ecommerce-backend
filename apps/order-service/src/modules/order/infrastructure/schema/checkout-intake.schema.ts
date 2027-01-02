import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgEnum, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import { entityId } from '@jcool/platform/database';
import { CHECKOUT_INTAKE_STATUSES, type CheckoutIntakeLine } from '../../domain/checkout-intake';

export const checkoutIntakeStatus = pgEnum('checkout_intake_status', CHECKOUT_INTAKE_STATUSES);

const instant = (name: string) => timestamp(name, { withTimezone: true });

/** Checkouts accepted into the queue. Rows settle once and are deleted by retention. */
export const checkoutIntakes = pgTable(
  'checkout_intakes',
  {
    id: entityId('id').primaryKey(),
    userId: entityId('user_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    status: checkoutIntakeStatus('status').notNull().default('QUEUED'),
    code: text('code'),
    // Minted before the order exists, as the stock gate keeps the place under it. No FK for that reason.
    orderId: entityId('order_id').notNull(),
    currency: text('currency').notNull(),
    lines: jsonb('lines').$type<CheckoutIntakeLine[]>().notNull(),
    // Where the request came from, only to count open rows per network; cleared when the row settles.
    clientNetwork: text('client_network'),
    leaseUntil: instant('lease_until'),
    expiresAt: instant('expires_at').notNull(),
    createdAt: instant('created_at').notNull(),
    settledAt: instant('settled_at'),
  },
  (t) => [
    // Partial, so every count and scan below reads the open rows alone, however many have settled.
    index('idx_checkout_intakes_queued')
      .on(t.createdAt, t.id)
      .where(sql`${t.status} = 'QUEUED'`),
    index('idx_checkout_intakes_leased')
      .on(t.leaseUntil)
      .where(sql`${t.status} = 'PROCESSING'`),
    index('idx_checkout_intakes_open_user')
      .on(t.userId)
      .where(sql`${t.status} IN ('QUEUED', 'PROCESSING')`),
    index('idx_checkout_intakes_open_network')
      .on(t.clientNetwork)
      .where(sql`${t.status} IN ('QUEUED', 'PROCESSING')`),
    index('idx_checkout_intakes_settled_at')
      .on(t.settledAt)
      .where(sql`${t.settledAt} IS NOT NULL`),
  ],
);

/**
 * What a checkout's Idempotency-Key stands for: an order written at once, or a queued checkout. Both paths
 * insert here in the transaction that takes the key, so its primary key is what keeps one from taking a key
 * the other has.
 */
export const orderRequestKeys = pgTable(
  'order_request_keys',
  {
    userId: entityId('user_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    orderId: entityId('order_id'),
    intakeId: entityId('intake_id').references(() => checkoutIntakes.id, { onDelete: 'cascade' }),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.idempotencyKey] }),
    check('ck_order_request_keys_one_target', sql`num_nonnulls(${t.orderId}, ${t.intakeId}) = 1`),
    index('idx_order_request_keys_intake')
      .on(t.intakeId)
      .where(sql`${t.intakeId} IS NOT NULL`),
    index('idx_order_request_keys_created_at').on(t.createdAt),
  ],
);

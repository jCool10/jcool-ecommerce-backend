import { check, index, integer, pgEnum, pgTable, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { entityId } from '@jcool/platform/database';

// No cross-context FK (variantId → product_variants, orderId → orders): the boundary is kept at the
// app layer. Stock is held (reserved) at placement, never subtracted from on-hand until commit.

export const reservationStatus = pgEnum('reservation_status', ['HELD', 'RELEASED', 'COMMITTED', 'RESTOCKED']);

export const reservationOrderStatus = pgEnum('reservation_order_status', [
  'HELD',
  'COMMITTED',
  'RELEASED',
  'FENCED',
  'RESTOCKED',
]);

// No default: the id comes from ID_GENERATOR, not the database.
const id = () => entityId('id').primaryKey();

const stamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

// `available = quantity_on_hand − quantity_reserved` is derived, deliberately not a column.
export const stockLevels = pgTable(
  'stock_levels',
  {
    id: id(),
    variantId: entityId('variant_id').notNull().unique(),
    quantityOnHand: integer('quantity_on_hand').notNull().default(0),
    quantityReserved: integer('quantity_reserved').notNull().default(0),
    // Optimistic-lock counter — CAS target for the version+retry strategy.
    version: integer('version').notNull().default(0),
    ...stamps,
  },
  (t) => [
    check('ck_stock_on_hand_nonneg', sql`${t.quantityOnHand} >= 0`),
    check('ck_stock_reserved_nonneg', sql`${t.quantityReserved} >= 0`),
    // Oversell invariant enforced at the data layer — Postgres refuses to commit
    // reserved > on_hand even if the app-layer lock is wrong.
    check('ck_stock_no_oversell', sql`${t.quantityReserved} <= ${t.quantityOnHand}`),
  ],
);

export const reservations = pgTable(
  'reservations',
  {
    id: id(),
    orderId: entityId('order_id').notNull(),
    variantId: entityId('variant_id').notNull(),
    quantity: integer('quantity').notNull(),
    status: reservationStatus('status').notNull().default('HELD'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    ...stamps,
  },
  (t) => [
    // One hold per (order, SKU); its left-most prefix also serves WHERE order_id = ?, which is how every
    // query reads this table.
    uniqueIndex('uq_reservations_order_variant').on(t.orderId, t.variantId),
  ],
);

// One row per order that went through the participant API. It is the TCC fence: every command locks
// it first, which is what makes a late Try after a Cancel (hanging) and a Cancel with no Try (empty
// rollback) answerable. Orders reserved through the legacy in-tx port never get one.
export const reservationOrders = pgTable(
  'reservation_orders',
  {
    orderId: entityId('order_id').primaryKey(),
    status: reservationOrderStatus('status').notNull(),
    holdUntil: timestamp('hold_until', { withTimezone: true }),
    ...stamps,
  },
  (t) => [
    // Partial: the sweep's queue is only ever HELD rows, so the index stays proportional to holds in
    // flight rather than to every order ever written — and it supplies the oldest-first sort.
    index('idx_reservation_orders_held_hold_until')
      .on(t.holdUntil)
      .where(sql`${t.status} = 'HELD'`),
  ],
);

import { type SQL, sql } from 'drizzle-orm';
import type { DrizzleDB, DrizzleTx } from '../../../database';
import { OPEN_INTAKE_STATUSES } from '../domain/checkout-intake';
import { Order } from '../domain/order.entity';
import { OrderStatus } from '../domain/order-status';
import { checkoutIntakes } from './schema/checkout-intake.schema';
import { orderItems, orders } from './schema/order.schema';

const IN_FLIGHT_STATUSES = [OrderStatus.RESERVING, OrderStatus.PENDING, OrderStatus.CONFIRMING];

/**
 * One checkout per user at a time, queued or not, so the count below is race-safe. Hashed whole: users who
 * registered close together share the leading bits of their ids.
 */
export async function lockUserCheckouts(userId: string, tx: DrizzleTx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}::uuid::text, 0))`);
}

/**
 * Orders in flight plus queued checkouts. A queued checkout whose order is in flight counts once, as the
 * order. One statement, so an order written between two reads cannot be missed or counted twice.
 */
export async function countCheckoutsInFlight(userId: string, db: DrizzleDB | DrizzleTx): Promise<number> {
  const { rows } = await db.execute<{ value: number }>(sql`select ${checkoutsInFlight(userId)} as value`);
  return rows[0].value;
}

export function checkoutsInFlight(userId: string): SQL<number> {
  const inFlight = sql`(${sql.join(
    IN_FLIGHT_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  )})`;
  const open = sql`(${sql.join(
    OPEN_INTAKE_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  )})`;
  return sql<number>`(
    (
      select count(*) from ${orders}
      where ${orders.userId} = ${userId} and ${orders.status} in ${inFlight}
    )::int + (
      select count(*) from ${checkoutIntakes}
      where ${checkoutIntakes.userId} = ${userId} and ${checkoutIntakes.status} in ${open}
        and not exists (
          select 1 from ${orders}
          where ${orders.id} = ${checkoutIntakes.orderId} and ${orders.status} in ${inFlight}
        )
    )::int
  )`;
}

/** Returns the order with its id. */
export async function insertReservingOrder(
  order: Order,
  { ids: [orderId, ...itemIds], idempotencyKey }: { ids: string[]; idempotencyKey: string | null },
  tx: DrizzleTx,
): Promise<Order> {
  await tx.insert(orders).values({
    id: orderId,
    userId: order.userId,
    status: order.status,
    currency: order.currency,
    totalAmount: order.totalAmountMinor,
    idempotencyKey,
    placedAt: order.placedAt,
    paymentDeadlineAt: order.paymentDeadlineAt,
  });
  await tx.insert(orderItems).values(
    order.items.map((item, index) => ({
      id: itemIds[index],
      orderId,
      skuId: item.skuId,
      productName: item.productName,
      unitPrice: item.unitPriceMinor,
      quantity: item.quantity,
    })),
  );
  return Order.rehydrate({ ...order, id: orderId, items: [...order.items] });
}

import { and, inArray, lt, sql } from 'drizzle-orm';
import { databaseGaugeProviders } from '@jcool/platform/metrics';
import type { DrizzleDB } from '../../../database';
import { OrderStatus } from '../domain/order-status';
import { orders } from './schema/order.schema';

export const ORDER_OVERDUE_OLDEST_SECONDS = 'order_overdue_oldest_seconds';

// Read from the orders rather than from Temporal, so an order whose run is gone still counts.
export const ORDER_OVERDUE_COLLECTOR_PROVIDERS = databaseGaugeProviders<DrizzleDB>({
  name: ORDER_OVERDUE_OLDEST_SECONDS,
  help: 'Seconds the oldest order still RESERVING, PENDING or CONFIRMING is past its payment deadline (0 when none is).',
  collector: 'order-overdue',
  async read(db) {
    const [row] = await db
      .select({
        oldestSeconds: sql<string>`coalesce(extract(epoch from now() - min(${orders.paymentDeadlineAt})), 0)`,
      })
      .from(orders)
      .where(
        and(
          inArray(orders.status, [OrderStatus.RESERVING, OrderStatus.PENDING, OrderStatus.CONFIRMING]),
          lt(orders.paymentDeadlineAt, sql`now()`),
        ),
      );
    return Number(row.oldestSeconds);
  },
});

import { eq, sql } from 'drizzle-orm';
import { databaseGaugeProviders } from '@jcool/platform/metrics';
import type { DrizzleDB } from '../../../database';
import { OrderStatus } from '../domain/order-status';
import { orders } from './schema/order.schema';

export const ORDER_REFUNDING_OLDEST_SECONDS = 'order_refunding_oldest_seconds';

export const ORDER_REFUNDING_COLLECTOR_PROVIDERS = databaseGaugeProviders<DrizzleDB>({
  name: ORDER_REFUNDING_OLDEST_SECONDS,
  help: 'Seconds since the oldest order still REFUNDING began its refund, i.e. a refund run not yet finished (0 when none).',
  collector: 'order-refunding',
  // REFUNDING is written once, when the run begins, so updated_at is when the refund started.
  async read(db) {
    const [row] = await db
      .select({
        oldestSeconds: sql<string>`coalesce(extract(epoch from now() - min(${orders.updatedAt})), 0)`,
      })
      .from(orders)
      .where(eq(orders.status, OrderStatus.REFUNDING));
    return Number(row.oldestSeconds);
  },
});

import { eq, sql } from 'drizzle-orm';
import { databaseGaugeProviders } from '@jcool/platform/metrics';
import type { DrizzleDB } from '../../../database';
import { PaymentOrderStatus } from '../domain/payment-order-status';
import { paymentOrders } from './schema/payment.schema';

export const PAYMENT_AUTHORIZED_UNCAPTURED_OLDEST_SECONDS = 'payment_authorized_uncaptured_oldest_seconds';

export const PAYMENT_AUTHORIZATION_COLLECTOR_PROVIDERS = databaseGaugeProviders<DrizzleDB>({
  name: PAYMENT_AUTHORIZED_UNCAPTURED_OLDEST_SECONDS,
  help: 'Seconds since the oldest payment still AUTHORIZED was authorized, i.e. money held but neither captured nor released (0 when none).',
  collector: 'payment-authorization',
  async read(db) {
    const [row] = await db
      .select({
        // Database clock, and 0 rather than NULL when nothing waits: a blank series cannot fire.
        oldestSeconds: sql<string>`coalesce(extract(epoch from now() - min(${paymentOrders.authorizedAt})), 0)`,
      })
      .from(paymentOrders)
      .where(eq(paymentOrders.status, PaymentOrderStatus.AUTHORIZED));
    return Number(row.oldestSeconds);
  },
});

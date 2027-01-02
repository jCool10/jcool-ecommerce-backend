import type { Provider } from '@nestjs/common';
import { count, eq, sql } from 'drizzle-orm';
import { databaseGaugeProviders } from '@jcool/platform/metrics';
import type { DrizzleDB } from '../../../database';
import { checkoutIntakes } from './schema/checkout-intake.schema';

export const CHECKOUT_INTAKE_QUEUED = 'checkout_intake_queued';
export const CHECKOUT_INTAKE_OLDEST_SECONDS = 'checkout_intake_oldest_seconds';
export const CHECKOUT_INTAKE_PROCESSING_OLDEST_SECONDS = 'checkout_intake_processing_oldest_seconds';

const queued = eq(checkoutIntakes.status, 'QUEUED');

// Read from the rows rather than from the BullMQ queue, which also holds messages of settled checkouts and
// loses sight of one it has given up on.
export const CHECKOUT_INTAKE_COLLECTOR_PROVIDERS: Provider[] = [
  ...databaseGaugeProviders<DrizzleDB>({
    name: CHECKOUT_INTAKE_QUEUED,
    help: 'Queued checkouts waiting for their turn.',
    collector: 'checkout-intake-queued',
    async read(db) {
      const [{ value }] = await db.select({ value: count() }).from(checkoutIntakes).where(queued);
      return value;
    },
  }),
  ...databaseGaugeProviders<DrizzleDB>({
    name: CHECKOUT_INTAKE_OLDEST_SECONDS,
    help: 'Seconds since the oldest checkout still waiting for its turn was accepted (0 when none waits).',
    collector: 'checkout-intake-oldest',
    async read(db) {
      const [{ value }] = await db
        .select({
          value: sql<string>`coalesce(extract(epoch from now() - min(${checkoutIntakes.createdAt})), 0)`,
        })
        .from(checkoutIntakes)
        .where(queued);
      return Number(value);
    },
  }),
  ...databaseGaugeProviders<DrizzleDB>({
    name: CHECKOUT_INTAKE_PROCESSING_OLDEST_SECONDS,
    help: 'Seconds since the oldest checkout that was taken and has not ended was accepted (0 when there is none).',
    collector: 'checkout-intake-processing-oldest',
    async read(db) {
      const [{ value }] = await db
        .select({
          value: sql<string>`coalesce(extract(epoch from now() - min(${checkoutIntakes.createdAt})), 0)`,
        })
        .from(checkoutIntakes)
        .where(eq(checkoutIntakes.status, 'PROCESSING'));
      return Number(value);
    },
  }),
];

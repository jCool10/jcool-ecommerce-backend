import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';
import { E2E_METRICS_TOKEN, scrapeMetrics } from '../setup/metrics.helper';

const OVERDUE = 'order_overdue_oldest_seconds';
type OrderStatus = (typeof schema.orderStatus.enumValues)[number];

describe('Overdue order gauge (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool({ METRICS_TOKEN: E2E_METRICS_TOKEN }));
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  // Dated by the database clock, which the gauge measures against.
  async function seed(status: OrderStatus, overdueSec: number | null): Promise<void> {
    const orderId = testId();
    await db.insert(schema.orders).values({ id: orderId, userId: testId(), status, currency: 'VND', totalAmount: 1 });
    if (overdueSec === null) return;
    await pool.query('UPDATE orders SET payment_deadline_at = now() - make_interval(secs => $1) WHERE id = $2', [
      overdueSec,
      orderId,
    ]);
  }

  const gauge = async () => (await scrapeMetrics(app)).value(OVERDUE);

  it.each(['RESERVING', 'PENDING', 'CONFIRMING'] as const)(
    'reports how far a %s order is past its deadline',
    async (status) => {
      await seed(status, 1_200);

      expect(await gauge()).toBeCloseTo(1_200, -1);
    },
  );

  it('reports the oldest of them', async () => {
    await seed('PENDING', 600);
    await seed('CONFIRMING', 5_000);
    await seed('RESERVING', 60);

    expect(await gauge()).toBeCloseTo(5_000, -1);
  });

  it('reports 0 for orders still in time, finished, refunding, or without a deadline', async () => {
    await seed('PENDING', -600);
    await seed('PENDING', null);
    await seed('DRAFT', null);
    for (const status of ['PAID', 'FAILED', 'EXPIRED', 'CANCELLED', 'REJECTED', 'REFUNDING', 'REFUNDED'] as const) {
      await seed(status, 9_000);
    }

    expect(await gauge()).toBe(0);
  });

  it('dates its last successful read', async () => {
    const metrics = await scrapeMetrics(app);

    for (const collector of ['order-overdue', 'order-refunding']) {
      const readAt = metrics.value('collector_last_success_timestamp_seconds', { collector });
      expect(Math.abs(Date.now() / 1000 - (readAt ?? 0)), collector).toBeLessThan(10);
    }
  });
});

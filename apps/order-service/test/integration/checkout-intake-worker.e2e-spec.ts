import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import { authHeader } from '../setup/bearer.helper';
import { eventually } from '../setup/eventually';
import { auditLedgerInvariants, buyerWithCart, seedSellableSku } from '../setup/fixtures/order-flow.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';
import { idempotencyKeyHeader } from '../setup/idempotency.helper';
import { sleep } from '../setup/sleep';
import { TemporalCable } from '../setup/temporal-cable';
import { temporalTaskQueueForCurrentSpec } from '../setup/temporal-task-queue';

const OUTAGE_MS = 10_000;

/** The relay, the queue worker and the recovery sweep all run, as in production. */
describe('Queued checkout worked off by the queue (integration, real Temporal)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  let cable: TemporalCable;

  beforeAll(async () => {
    cable = await TemporalCable.to(inject('TEMPORAL_ADDRESS'));
    ({ app, pool, db } = await createTestAppWithPool({
      CHECKOUT_INTAKE_ENABLED: 'true',
      CHECKOUT_INTAKE_RECOVERY_ENABLED: 'true',
      CHECKOUT_INTAKE_RECOVERY_INTERVAL_MS: '1000',
      CHECKOUT_ADMIT_PER_SEC: '10',
      CHECKOUT_INTAKE_CONCURRENCY: '4',
      DB_POOL_MAX: '20',
      OUTBOX_RELAY_ENABLED: 'true',
      QUEUE_WORKER_ENABLED: 'true',
      TEMPORAL_ADDRESS: cable.address,
      TEMPORAL_TASK_QUEUE: temporalTaskQueueForCurrentSpec('cable'),
      TEMPORAL_WORKER_SHUTDOWN_GRACE_MS: '500',
      TEMPORAL_WORKER_SHUTDOWN_FORCE_MS: '500',
    }));
  });
  closeAppAfterAll(() => app);
  afterAll(() => cable.pull());
  resetDatabaseBeforeEach(() => pool);

  const statuses = async () =>
    (await db.select({ status: schema.checkoutIntakes.status }).from(schema.checkoutIntakes)).map((row) => row.status);

  it('places what was queued while Temporal was away once it is back', async () => {
    const { variantId } = await seedSellableSku(app, { onHand: 50 });
    const tokens = await Promise.all(Array.from({ length: 8 }, () => buyerWithCart(app, variantId)));
    await cable.pull();

    const accepted = await Promise.all(
      tokens.map((token) =>
        request(app.getHttpServer())
          .post('/orders')
          .set(authHeader(token))
          .set({ ...idempotencyKeyHeader(), Prefer: 'respond-async' }),
      ),
    );
    expect(accepted.map(({ status }) => status)).toEqual(tokens.map(() => 202));
    await sleep(OUTAGE_MS);
    expect(new Set(await statuses())).toEqual(new Set(['QUEUED']));
    expect(await db.select().from(schema.orders)).toEqual([]);

    await cable.plug();

    const ended = await eventually(
      statuses,
      (now) => now.every((status) => status !== 'QUEUED' && status !== 'PROCESSING'),
      50_000,
    );
    expect(ended).toEqual(tokens.map(() => 'PLACED'));
    const placed = (await db.select().from(schema.orders)).filter(({ status }) => status === 'PENDING');
    expect(placed).toHaveLength(tokens.length);
    expect(new Set(placed.map(({ userId }) => userId)).size).toBe(tokens.length);
    expect((await auditLedgerInvariants(app)).violations).toEqual([]);
  }, 90_000);
});

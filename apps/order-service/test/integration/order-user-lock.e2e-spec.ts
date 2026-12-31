import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { sampleId, testId } from '@jcool/testing/entity-ids';
import {
  ORDER_REPOSITORY,
  type OrderRepositoryPort,
} from '../../src/modules/order/application/ports/order-repository.port';
import { OrderItem } from '../../src/modules/order/domain/order-item.entity';
import { Order } from '../../src/modules/order/domain/order.entity';
import { waitUntilBlockedOnLock } from '../setup/fixtures/inventory.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';

describe('One checkout per user at a time (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let repo: OrderRepositoryPort;

  // Neighbours in time: the two ids share every leading bit.
  const USER = sampleId(0xa);
  const NEIGHBOUR = sampleId(0xb);

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
    repo = app.get<OrderRepositoryPort>(ORDER_REPOSITORY);
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  const place = (userId: string) => {
    const now = new Date();
    const order = Order.create(userId, 'VND', [OrderItem.of(testId(), 'Widget', 125_000, 1)]);
    return repo.createReserving({
      order: order.reserve(now, new Date(now.getTime() + 3_600_000)),
      idempotencyKey: null,
    });
  };

  /** Holds the checkout lock of `userId`, as another replica's transaction would, while `during` runs. */
  async function whileCheckingOut(userId: string, during: () => Promise<void>): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))', [userId]);
      await during();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }

  it.each([
    ['the same id', USER],
    ['the id in capitals', USER.toUpperCase()],
  ])('makes a second checkout of the user wait, given %s', async (_case, userId) => {
    let placed = false;
    let second: Promise<void> | undefined;

    await whileCheckingOut(USER, async () => {
      second = place(userId).then(() => {
        placed = true;
      });
      await waitUntilBlockedOnLock(pool, { subject: 'the second checkout' });
      expect(placed).toBe(false);
    });
    await second;

    expect(placed).toBe(true);
  });

  it('lets another user check out meanwhile', async () => {
    await whileCheckingOut(USER, async () => {
      expect((await place(NEIGHBOUR)).created).toBe(true);
    });
  });
});

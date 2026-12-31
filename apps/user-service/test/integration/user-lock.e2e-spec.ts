import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { sampleId } from '@jcool/testing/entity-ids';
import type { DrizzleDB } from '../../src/database';
import { lockUser } from '../../src/modules/user/infrastructure/lock-user';
import { closeAppAfterAll, createTestAppWithPool } from '../setup/harness';
import { waitForLockWaiters } from '../setup/lock-waiters.helper';

describe('User lock (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;

  // Neighbours in time: the two ids share every leading bit.
  const USER = sampleId(0xa);
  const NEIGHBOUR = sampleId(0xb);

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);

  /** Holds the lock of `userId` while `during` runs. */
  async function whileLocked(userId: string, during: () => Promise<void>): Promise<void> {
    await db.transaction(async (tx) => {
      await lockUser(tx, userId);
      await during();
    });
  }

  it('makes a second transaction of the same user wait, whichever way the id is spelled', async () => {
    let entered = false;
    let second: Promise<void> | undefined;

    await whileLocked(USER, async () => {
      second = whileLocked(USER.toUpperCase(), () => {
        entered = true;
        return Promise.resolve();
      });
      await waitForLockWaiters(pool, 1);
      expect(entered).toBe(false);
    });
    await second;

    expect(entered).toBe(true);
  });

  it('lets two users through side by side', async () => {
    let entered = false;

    await whileLocked(USER, () =>
      whileLocked(NEIGHBOUR, () => {
        entered = true;
        return Promise.resolve();
      }),
    );

    expect(entered).toBe(true);
  });
});

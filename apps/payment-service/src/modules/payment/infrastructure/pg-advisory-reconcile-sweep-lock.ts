import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { PG_POOL } from '../../../database';
import type { LockedRun, ReconcileSweepLockPort } from '../application/ports/reconcile-sweep-lock.port';

// Any fixed pair names the lock; it only has to stay put and differ from this database's other advisory locks.
export const RECONCILE_SWEEP_LOCK_KEY: readonly [number, number] = [0x7a_00_0001, 1];

const unlocked = (client: PoolClient): Promise<boolean> =>
  client.query('select pg_advisory_unlock($1, $2)', [...RECONCILE_SWEEP_LOCK_KEY]).then(
    () => true,
    () => false,
  );

/**
 * A session lock on a connection of its own, not a transaction-scoped one: the sweep calls Stripe for
 * every row, and a transaction left open across those calls would sit idle in transaction.
 */
@Injectable()
export class PgAdvisoryReconcileSweepLock implements ReconcileSweepLockPort {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async tryRun<T>(work: () => Promise<T>): Promise<LockedRun<T>> {
    const client = await this.pool.connect();
    // Until known otherwise: a lock query that failed on the way back may still have taken it.
    let held = true;
    try {
      const { rows } = await client.query<{ locked: boolean }>('select pg_try_advisory_lock($1, $2) as locked', [
        ...RECONCILE_SWEEP_LOCK_KEY,
      ]);
      held = rows[0]?.locked === true;
      if (!held) return { ran: false };
      try {
        return { ran: true, value: await work() };
      } finally {
        // A failed unlock leaves the outcome of the sweep standing; destroying the connection frees the lock.
        held = !(await unlocked(client));
      }
    } finally {
      // Back in the pool still holding the lock, the connection would keep every replica out for good.
      client.release(held);
    }
  }
}

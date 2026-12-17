import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { PgAdvisoryReconcileSweepLock } from './pg-advisory-reconcile-sweep-lock';

type Answer = 'free' | 'taken' | 'fails';

function setup(lock: Answer, unlock: 'ok' | 'fails' = 'ok') {
  const query = vi.fn((sql: string) => {
    if (sql.includes('pg_try_advisory_lock')) {
      if (lock === 'fails') return Promise.reject(new Error('connection lost'));
      return Promise.resolve({ rows: [{ locked: lock === 'free' }] });
    }
    if (unlock === 'fails') return Promise.reject(new Error('connection lost'));
    return Promise.resolve({ rows: [] });
  });
  const release = vi.fn();
  const client = { query, release } as unknown as PoolClient;
  const pool = { connect: () => Promise.resolve(client) } as unknown as Pool;
  const unlocks = () => query.mock.calls.filter(([sql]) => sql.includes('pg_advisory_unlock')).length;
  return { lock: new PgAdvisoryReconcileSweepLock(pool), release, unlocks };
}

describe('PgAdvisoryReconcileSweepLock', () => {
  it('runs the work, unlocks, and hands the connection back', async () => {
    const { lock, release, unlocks } = setup('free');

    await expect(lock.tryRun(() => Promise.resolve(7))).resolves.toEqual({ ran: true, value: 7 });

    expect(unlocks()).toBe(1);
    expect(release).toHaveBeenCalledWith(false);
  });

  it('skips the work while another session holds the lock', async () => {
    const { lock, release, unlocks } = setup('taken');
    const work = vi.fn(() => Promise.resolve(7));

    await expect(lock.tryRun(work)).resolves.toEqual({ ran: false });

    expect(work).not.toHaveBeenCalled();
    expect(unlocks()).toBe(0);
    expect(release).toHaveBeenCalledWith(false);
  });

  it('unlocks after work that failed, and rethrows its error', async () => {
    const { lock, release, unlocks } = setup('free');

    await expect(lock.tryRun(() => Promise.reject(new Error('stripe down')))).rejects.toThrow('stripe down');

    expect(unlocks()).toBe(1);
    expect(release).toHaveBeenCalledWith(false);
  });

  it('destroys the connection when the lock query fails, since it may have taken the lock', async () => {
    const { lock, release } = setup('fails');

    await expect(lock.tryRun(() => Promise.resolve(7))).rejects.toThrow('connection lost');

    expect(release).toHaveBeenCalledWith(true);
  });

  it('keeps the outcome of the work and destroys the connection when the unlock fails', async () => {
    const { lock, release } = setup('free', 'fails');

    await expect(lock.tryRun(() => Promise.resolve(7))).resolves.toEqual({ ran: true, value: 7 });

    expect(release).toHaveBeenCalledWith(true);
  });

  it("surfaces the work's error, not the unlock's, when both fail", async () => {
    const { lock, release } = setup('free', 'fails');

    await expect(lock.tryRun(() => Promise.reject(new Error('stripe down')))).rejects.toThrow('stripe down');

    expect(release).toHaveBeenCalledWith(true);
  });
});

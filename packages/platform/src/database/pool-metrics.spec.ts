import type { FactoryProvider } from '@nestjs/common';
import { register } from 'prom-client';
import { describe, expect, it } from 'vitest';
import {
  DB_POOL_CONNECTIONS,
  DB_POOL_WAITING_CLIENTS,
  POOL_METRIC_PROVIDERS,
  bindPoolMetrics,
  unbindPoolMetrics,
  type PoolCounters,
} from './pool-metrics';

// Through the real factories, so the collect hooks land in the default registry as DrizzleModule
// leaves them. willsoto puts its own options token first in `inject`.
for (const provider of POOL_METRIC_PROVIDERS as FactoryProvider[]) {
  provider.useFactory(undefined);
}

function fakePool(counters: PoolCounters): PoolCounters {
  return { ...counters };
}

async function scrape(series: string): Promise<number | undefined> {
  const line = (await register.metrics()).split('\n').find((candidate) => candidate.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

const TOTAL = `${DB_POOL_CONNECTIONS}{state="total"}`;
const IDLE = `${DB_POOL_CONNECTIONS}{state="idle"}`;

describe('pg pool metrics', () => {
  // Must stay first: binding is process-wide, so the never-yet-bound state is only reachable here.
  it('publishes nothing until a pool is bound', async () => {
    await expect(scrape(TOTAL)).resolves.toBeUndefined();
    await expect(scrape(IDLE)).resolves.toBeUndefined();
    await expect(scrape(DB_POOL_WAITING_CLIENTS)).resolves.toBeUndefined();
  });

  it('follows the pool counters at every scrape', async () => {
    const pool = fakePool({ totalCount: 3, idleCount: 1, waitingCount: 0 });
    bindPoolMetrics(pool);

    await expect(scrape(TOTAL)).resolves.toBe(3);
    await expect(scrape(IDLE)).resolves.toBe(1);
    await expect(scrape(DB_POOL_WAITING_CLIENTS)).resolves.toBe(0);

    Object.assign(pool, { totalCount: 10, idleCount: 0, waitingCount: 7 });

    await expect(scrape(TOTAL)).resolves.toBe(10);
    await expect(scrape(IDLE)).resolves.toBe(0);
    await expect(scrape(DB_POOL_WAITING_CLIENTS)).resolves.toBe(7);
    unbindPoolMetrics(pool);
  });

  // The registry get-or-creates by name, so a collect hook that captured its pool would keep
  // reporting the first app built in the process.
  it('follows the most recently bound pool, and an older one unbinding leaves it in place', async () => {
    const older = fakePool({ totalCount: 2, idleCount: 2, waitingCount: 0 });
    const newer = fakePool({ totalCount: 5, idleCount: 1, waitingCount: 4 });
    bindPoolMetrics(older);
    bindPoolMetrics(newer);

    unbindPoolMetrics(older);

    await expect(scrape(TOTAL)).resolves.toBe(5);
    await expect(scrape(DB_POOL_WAITING_CLIENTS)).resolves.toBe(4);
    unbindPoolMetrics(newer);
  });

  // Withdrawn rather than left at the last value: a closed pool is not one with zero waiters.
  it('withdraws every series once the pool unbinds', async () => {
    const pool = fakePool({ totalCount: 4, idleCount: 4, waitingCount: 1 });
    bindPoolMetrics(pool);
    await expect(scrape(TOTAL)).resolves.toBe(4);

    unbindPoolMetrics(pool);

    await expect(scrape(TOTAL)).resolves.toBeUndefined();
    await expect(scrape(IDLE)).resolves.toBeUndefined();
    await expect(scrape(DB_POOL_WAITING_CLIENTS)).resolves.toBeUndefined();
  });
});

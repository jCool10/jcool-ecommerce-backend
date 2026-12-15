import type { FactoryProvider } from '@nestjs/common';
import type { Pool } from 'pg';
import { register } from 'prom-client';
import { describe, expect, it, vi } from 'vitest';
import { DrizzleModule } from './drizzle.module';
import { DB_POOL_CONNECTIONS, POOL_METRIC_PROVIDERS } from './pool-metrics';

for (const provider of POOL_METRIC_PROVIDERS as FactoryProvider[]) {
  provider.useFactory(undefined);
}

const TOTAL = `${DB_POOL_CONNECTIONS}{state="total"}`;

async function scrapeTotal(): Promise<number | undefined> {
  const line = (await register.metrics()).split('\n').find((candidate) => candidate.startsWith(`${TOTAL} `));
  return line === undefined ? undefined : Number(line.slice(TOTAL.length + 1));
}

describe('DrizzleModule pool metrics lifecycle', () => {
  it('publishes its pool from init, and withdraws it before the pool ends at shutdown', async () => {
    let totalWhenEnding: number | undefined | 'not ended' = 'not ended';
    const pool = {
      totalCount: 4,
      idleCount: 2,
      waitingCount: 0,
      end: vi.fn(async () => {
        totalWhenEnding = await scrapeTotal();
      }),
    };
    const module = new DrizzleModule(pool as unknown as Pool);

    module.onModuleInit();
    await expect(scrapeTotal()).resolves.toBe(4);

    await module.onApplicationShutdown();
    expect(pool.end).toHaveBeenCalledOnce();
    expect(totalWhenEnding).toBeUndefined();
  });
});

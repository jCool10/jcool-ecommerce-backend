import type { FactoryProvider } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool, PoolClient } from 'pg';
import { register } from 'prom-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { type FakePostgresServer, startFakePostgresServer } from '../testing/fake-postgres-server';
import { DrizzleModule } from './drizzle.module';
import { PG_POOL } from './drizzle.tokens';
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

describe('DrizzleModule when a checked-out connection fails', () => {
  let server: FakePostgresServer;
  let pool: Pool;
  const logger = { setContext: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeEach(async () => {
    vi.clearAllMocks();
    server = await startFakePostgresServer({ unanswered: /never_answered/ });
    const config = fakeConfigService({
      'database.url': server.connectionString,
      'database.poolMax': 1,
      'database.queryTimeoutMs': 500,
      'database.statementTimeoutMs': 400,
    });
    const provider = DrizzleModule.forRoot({ schema: {} }).providers?.find(
      (candidate): candidate is FactoryProvider<Pool> => 'provide' in candidate && candidate.provide === PG_POOL,
    );
    pool = provider?.useFactory(config, logger) as Pool;
  });

  afterEach(async () => {
    await pool.end();
    await server.close();
  });

  async function expectRecovery(): Promise<void> {
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();

    await drizzle(pool).execute(sql`select 1`);
    expect(server.connectionCount()).toBe(2);
  }

  it('rejects a transaction that was idle between statements and reconnects', async () => {
    const disconnected = new Promise<void>((resolve) => {
      pool.once('connect', (client: PoolClient) => client.once('end', resolve));
    });
    const transaction = drizzle(pool).transaction(async (tx) => {
      server.dropConnections();
      await disconnected;
      await tx.execute(sql`select 1`);
    });

    await expect(transaction).rejects.toThrow();
    await expectRecovery();
  });

  it('rejects a transaction whose statement was running and reconnects', async () => {
    const transaction = drizzle(pool).transaction(async (tx) => {
      // Drizzle sends a query only once something awaits it.
      const running = tx.execute(sql`select never_answered()`).then((result) => result);
      await vi.waitFor(() => expect(server.queries).toContain('select never_answered()'));
      server.dropConnections();
      await running;
    });

    await expect(transaction).rejects.toThrow();
    await expectRecovery();
  });

  // Returned to the pool, the connection would keep every later borrower waiting behind the first query.
  it('replaces the connection of a transaction whose statement the server never answered', async () => {
    const transaction = drizzle(pool).transaction((tx) => tx.execute(sql`select never_answered()`));

    await expect(transaction).rejects.toMatchObject({ cause: { message: 'Query read timeout' } });
    await expectRecovery();
  });

  it('replaces the connection of a lone statement the server never answered', async () => {
    await expect(drizzle(pool).execute(sql`select never_answered()`)).rejects.toThrow();

    await drizzle(pool).execute(sql`select 1`);
    expect(server.connectionCount()).toBe(2);
  });

  it('asks the server to cancel a long statement', async () => {
    await drizzle(pool).execute(sql`select 1`);

    expect(server.startupParameters[0]).toMatchObject({ statement_timeout: '400' });
  });
});

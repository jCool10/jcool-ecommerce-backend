import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FakePostgresServer, startFakePostgresServer } from '../testing/fake-postgres-server';
import { createMigrationPool } from './migration-pool';

describe('createMigrationPool', () => {
  let server: FakePostgresServer;

  beforeEach(async () => {
    vi.stubEnv('MIGRATION_LOCK_TIMEOUT_MS', undefined);
    server = await startFakePostgresServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await server.close();
  });

  async function startupParametersFor(lockTimeout: string | undefined): Promise<Record<string, string>> {
    vi.stubEnv('MIGRATION_LOCK_TIMEOUT_MS', lockTimeout);
    const pool = createMigrationPool(server.connectionString);
    await pool.query('select 1');
    await pool.end();
    return server.startupParameters.at(-1) ?? {};
  }

  // An index build may take as long as it needs; only the wait for a lock is bounded.
  it('bounds lock waits at 5 seconds by default, and never the statements', async () => {
    const parameters = await startupParametersFor(undefined);

    expect(parameters).toMatchObject({ lock_timeout: '5000' });
    expect(parameters).not.toHaveProperty('statement_timeout');
  });

  it('takes the wait from MIGRATION_LOCK_TIMEOUT_MS, where 0 waits forever', async () => {
    await expect(startupParametersFor('250')).resolves.toMatchObject({ lock_timeout: '250' });
    await expect(startupParametersFor('0')).resolves.not.toHaveProperty('lock_timeout');
  });

  // Read by parseInt, '5s' would become a 5 ms wait.
  it('refuses a value that is not a whole number of milliseconds', () => {
    for (const value of ['5s', '-1', '1.5', '']) {
      vi.stubEnv('MIGRATION_LOCK_TIMEOUT_MS', value);
      expect(() => createMigrationPool(server.connectionString), value).toThrow(/MIGRATION_LOCK_TIMEOUT_MS/);
    }
  });

  it('survives losing its connection mid-migration', async () => {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pool = createMigrationPool(server.connectionString);
    const client = await pool.connect();
    const disconnected = new Promise<void>((resolve) => client.once('end', resolve));

    server.dropConnections();
    await disconnected;
    client.release();
    await pool.end();

    expect(reported).toHaveBeenCalledOnce();
  });
});

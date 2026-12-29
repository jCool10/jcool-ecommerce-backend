import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { runMigrations } from '../../src/database/migrate';
import { currentWorkerId, withDatabase } from '../setup/worker-resources';

const LOCK_TIMEOUT_MS = 1_500;
const DATABASE = `migration_lock_w${currentWorkerId()}`;

/** A database of its own: the worker's one must not keep the trial migration. */
describe('Migration lock timeout (integration, real Postgres)', () => {
  let admin: Pool;
  let pool: Pool;
  let folder: string;
  let databaseUrl: string;

  beforeAll(async () => {
    admin = new Pool({ connectionString: inject('PG_BASE_URL'), max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS "${DATABASE}"`);
    await admin.query(`CREATE DATABASE "${DATABASE}"`);
    databaseUrl = withDatabase(inject('PG_BASE_URL'), DATABASE);
    pool = new Pool({ connectionString: databaseUrl, max: 4 });
    await pool.query('CREATE TABLE orders (id bigint PRIMARY KEY)');

    folder = mkdtempSync(join(tmpdir(), 'lock-timeout-migrations-'));
    mkdirSync(join(folder, 'meta'));
    writeFileSync(join(folder, '0000_probe.sql'), 'ALTER TABLE orders ADD COLUMN probe integer;');
    const entries = [{ idx: 0, version: '7', when: 1, tag: '0000_probe', breakpoints: true }];
    writeFileSync(
      join(folder, 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'postgresql', entries }),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await pool.end();
    // Not FORCE: `pool.end()` returns before its sockets close, and killing one is an uncaught error.
    await admin.query(`DROP DATABASE IF EXISTS "${DATABASE}"`);
    await admin.end();
    rmSync(folder, { recursive: true, force: true });
  });

  it('gives up on a held table, frees the readers queued behind it, and applies on a rerun', async () => {
    vi.stubEnv('MIGRATION_LOCK_TIMEOUT_MS', String(LOCK_TIMEOUT_MS));
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE orders IN ACCESS SHARE MODE');

      const migration = runMigrations(databaseUrl, folder).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.waitFor(
        async () => {
          const { rows } = await pool.query(
            `select 1 from pg_locks where relation = 'orders'::regclass and mode = 'AccessExclusiveLock' and not granted`,
          );
          expect(rows).toHaveLength(1);
        },
        { timeout: 5_000 },
      );

      const queuedAt = Date.now();
      await pool.query('select count(*) from orders');
      expect(Date.now() - queuedAt).toBeLessThan(LOCK_TIMEOUT_MS + 1_000);

      await expect(migration).resolves.toMatchObject({ cause: { code: '55P03' } });
      const { rows } = await pool.query('select 1 from drizzle.__drizzle_migrations');
      expect(rows).toEqual([]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }

    await runMigrations(databaseUrl, folder);
    await expect(pool.query('select probe from orders')).resolves.toBeDefined();
  }, 15_000);
});

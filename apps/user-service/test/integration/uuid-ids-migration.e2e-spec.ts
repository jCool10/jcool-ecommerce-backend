import { rmSync } from 'node:fs';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { NUMERIC_ID_COLUMNS } from '@jcool/testing/entity-ids';
import { migrationsBefore } from '@jcool/testing/migrations-before';
import { MIGRATIONS_FOLDER, runMigrations } from '../../src/database/migrate';
import { currentWorkerId, withDatabase } from '../setup/worker-resources';

const DATABASE = `uuid_ids_w${currentWorkerId()}`;

/** Numbers cannot become uuids, so the migration takes only a database without rows. */
describe('Migration to uuid ids (integration, real Postgres)', () => {
  let admin: Pool;
  let pool: Pool;
  let before: string;
  let databaseUrl: string;

  beforeAll(async () => {
    admin = new Pool({ connectionString: inject('PG_BASE_URL'), max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS "${DATABASE}"`);
    await admin.query(`CREATE DATABASE "${DATABASE}"`);
    databaseUrl = withDatabase(inject('PG_BASE_URL'), DATABASE);
    pool = new Pool({ connectionString: databaseUrl, max: 1 });
    before = migrationsBefore(MIGRATIONS_FOLDER, '0004_uuid_ids');
    await runMigrations(databaseUrl, before);
  });

  afterAll(async () => {
    await pool.end();
    // Not FORCE: `pool.end()` returns before its sockets close, and killing one is an uncaught error.
    await admin.query(`DROP DATABASE IF EXISTS "${DATABASE}"`);
    await admin.end();
    rmSync(before, { recursive: true, force: true });
  });

  it('stops at a table that holds a row, naming it, and changes nothing; then converts the empty database', async () => {
    const numericColumns = async () => (await pool.query(NUMERIC_ID_COLUMNS)).rows;
    const found = await numericColumns();
    expect(found).not.toEqual([]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash) VALUES (137465797020397179, 'old@test.local', 'not-a-hash')`,
    );

    await expect(runMigrations(databaseUrl)).rejects.toMatchObject({
      cause: { message: expect.stringContaining('table users') as unknown },
    });
    expect(await numericColumns()).toEqual(found);
    expect((await pool.query('SELECT id::text FROM users')).rows).toEqual([{ id: '137465797020397179' }]);

    await pool.query('DELETE FROM users');
    await runMigrations(databaseUrl);
    expect(await numericColumns()).toEqual([]);
    expect((await pool.query(`SELECT to_regclass('identity_key_pin') AS pin`)).rows).toEqual([{ pin: null }]);
  });
});

import { rmSync } from 'node:fs';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { testId } from '@jcool/testing/entity-ids';
import { migrationsBefore } from '@jcool/testing/migrations-before';
import { MIGRATIONS_FOLDER, runMigrations } from '../../src/database/migrate';
import { currentWorkerId, withDatabase } from '../setup/worker-resources';

const DATABASE = `checkout_intakes_w${currentWorkerId()}`;

describe('Migration that adds the checkout queue (integration, real Postgres)', () => {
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
    before = migrationsBefore(MIGRATIONS_FOLDER, '0005_checkout_intakes');
    await runMigrations(databaseUrl, before);
  });

  afterAll(async () => {
    await pool.end();
    // Not FORCE: `pool.end()` returns before its sockets close, and killing one is an uncaught error.
    await admin.query(`DROP DATABASE IF EXISTS "${DATABASE}"`);
    await admin.end();
    rmSync(before, { recursive: true, force: true });
  });

  it('carries the keys of the orders already placed over, and leaves out an order without one', async () => {
    const [keyed, keyless, userId] = [testId(), testId(), testId()];
    await pool.query(
      `INSERT INTO orders (id, user_id, status, currency, total_amount, idempotency_key, created_at)
       VALUES ($1, $3, 'PAID', 'VND', 100000, 'key-1', '2026-12-01T00:00:00Z'),
              ($2, $3, 'REJECTED', 'VND', 100000, NULL, '2026-12-01T00:00:00Z')`,
      [keyed, keyless, userId],
    );

    await runMigrations(databaseUrl);

    const { rows } = await pool.query('SELECT * FROM order_request_keys');
    expect(rows).toEqual([
      {
        user_id: userId,
        idempotency_key: 'key-1',
        order_id: keyed,
        intake_id: null,
        created_at: new Date('2026-12-01T00:00:00Z'),
      },
    ]);
  });
});

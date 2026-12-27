import type { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DrizzleDB } from '../../src/database';
import { closeAppAfterAll, createTestAppWithPool } from '../setup/harness';

const STATEMENT_TIMEOUT_MS = 1_000;

describe('Statement timeout (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool({ DB_STATEMENT_TIMEOUT_MS: String(STATEMENT_TIMEOUT_MS) }));
  });

  closeAppAfterAll(() => app);

  it('cancels a long statement, rolls its transaction back and keeps the connection', async () => {
    let backend: number | undefined;
    const startedAt = Date.now();

    const transaction = db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      backend = rows[0].pid;
      await tx.execute(sql`create table statement_timeout_probe ()`);
      await tx.execute(sql`select pg_sleep(5)`);
    });

    await expect(transaction).rejects.toMatchObject({ cause: { code: '57014' } });
    expect(Date.now() - startedAt).toBeLessThan(4_000);

    const { rows } = await pool.query<{ probe: string | null; alive: boolean }>(
      `select to_regclass('statement_timeout_probe') as probe,
              exists (select 1 from pg_stat_activity where pid = $1) as alive`,
      [backend],
    );
    expect(rows).toEqual([{ probe: null, alive: true }]);
  });
});

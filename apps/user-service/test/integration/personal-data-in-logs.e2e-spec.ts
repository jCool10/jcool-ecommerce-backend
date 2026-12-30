import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { capturedStdout } from '@jcool/testing/captured-stdout';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';

const EMAIL = 'canary-signup@example.com';

describe('Personal data in the log of a failed statement (integration)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  it('logs the statement and the reason of a failed signup, never the email or the password hash', async () => {
    await pool.query(`
      CREATE FUNCTION refuse_signup() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'signup refused by the test' USING DETAIL = 'row held ' || NEW.email; END $$;
      CREATE TRIGGER refuse_signup BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION refuse_signup();
    `);
    let body: unknown;
    let output: string;
    try {
      output = await capturedStdout(async () => {
        const res = await request(app.getHttpServer())
          .post('/auth/register')
          .send({ email: EMAIL, password: 'Password123!' })
          .expect(500);
        body = res.body;
      });
    } finally {
      await pool.query('DROP FUNCTION refuse_signup() CASCADE');
    }

    expect(output).toContain('insert into');
    expect(output).toContain('signup refused by the test');
    expect(output).toContain('P0001');
    expect(output + JSON.stringify(body)).not.toMatch(/canary|argon2id/);
  });
});

import type { INestApplication } from '@nestjs/common';
import { decodeJwt } from 'jose';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { isEntityId } from '@jcool/kernel';
import { authHeader, loginAs } from '../setup/auth.helper';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';

describe('User ids across the auth paths (integration)', () => {
  let app: INestApplication;
  let pool: Pool;

  const password = 'Password123!';

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  it('answers register with the id it stored, and hands it back through login, the token and /auth/me', async () => {
    const email = 'ids-register@test.local';

    const res = await request(app.getHttpServer()).post('/auth/register').send({ email, password }).expect(201);

    const id = res.body.id as string;
    expect(isEntityId(id)).toBe(true);
    const { rows } = await pool.query<{ id: string; type: string }>(
      `SELECT id::text AS id, pg_typeof(id)::text AS type FROM users WHERE email = $1`,
      [email],
    );
    expect(rows).toEqual([{ id, type: 'uuid' }]);

    const session = await loginAs(app, { email, password });
    expect(decodeJwt(session.accessToken).sub).toBe(id);
    const me = await request(app.getHttpServer()).get('/auth/me').set(authHeader(session.accessToken)).expect(200);
    expect(me.body.id).toBe(id);
  });
});

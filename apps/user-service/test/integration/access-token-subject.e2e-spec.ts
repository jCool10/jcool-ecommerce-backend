import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { NOT_ENTITY_IDS, testId } from '@jcool/testing/entity-ids';
import { AuthTokensService } from '../../src/modules/user/application/services/auth-tokens.service';
import { authHeader } from '../setup/auth.helper';
import { createTestUser } from '../setup/fixtures/user.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';

describe('Access token subject (integration)', () => {
  let app: INestApplication;
  let pool: Pool;

  const me = (token: string) => request(app.getHttpServer()).get('/auth/me').set(authHeader(token));
  // Signed with this app's own key, so the subject is the only thing that can be refused.
  const tokenFor = (sub: string) => app.get(AuthTokensService).signAccess({ userId: sub, role: 'CUSTOMER' });

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  it('refuses a correctly signed token whose subject is no id', async () => {
    const statuses: number[] = [];
    for (const sub of NOT_ENTITY_IDS) statuses.push((await me(await tokenFor(sub))).status);

    expect(statuses).toEqual(NOT_ENTITY_IDS.map(() => 401));
  });

  it('refuses a subject it does not hold', async () => {
    expect((await me(await tokenFor(testId()))).status).toBe(401);
  });

  it('answers with the stored spelling of the id, however the token spells it', async () => {
    const { user } = await createTestUser(app);

    const answer = await me(await tokenFor(user.id.toUpperCase()));

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ id: user.id });
  });
});

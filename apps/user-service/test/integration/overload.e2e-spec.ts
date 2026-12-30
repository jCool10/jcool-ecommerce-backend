import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/modules/user/application/sha256-hex';
import { createTestUser } from '../setup/fixtures/user.fixture';
import { closeAppAfterAll, createTestAppWithPool, redisOf, resetDatabaseBeforeEach } from '../setup/harness';
import { E2E_METRICS_TOKEN, metricsAuthHeader } from '../setup/metrics.helper';

const password = 'Password123!';

const loginMany = (app: INestApplication, emails: string[]): Promise<request.Response[]> =>
  Promise.all(
    emails.map((email) =>
      request(app.getHttpServer())
        .post('/auth/login')
        .send({ email, password })
        .then((res) => res),
    ),
  );

const metric = async (app: INestApplication, line: RegExp): Promise<number> => {
  const { text } = await request(app.getHttpServer()).get('/metrics').set(metricsAuthHeader()).expect(200);
  return Number(line.exec(text)?.[1] ?? 0);
};

describe('More logins than the hasher has room for (integration)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool({
      ARGON2_MAX_CONCURRENT: '1',
      ARGON2_MAX_QUEUED: '1',
      METRICS_TOKEN: E2E_METRICS_TOKEN,
    }));
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  // A 401 here would tell someone with the right password that it is wrong, and lock them out for it.
  it('answers the excess 503, never as a wrong password', async () => {
    const { user } = await createTestUser(app, { password });
    const failedLogins = /auth_events_total\{event="login\.failed",outcome="failure"\} (\d+)/;
    const failedBefore = await metric(app, failedLogins);

    const answers = await loginMany(app, new Array<string>(5).fill(user.email));

    const statuses = answers.map(({ status }) => status);
    expect(new Set(statuses)).toEqual(new Set([200, 503]));
    for (const refused of answers.filter(({ status }) => status === 503)) {
      expect(refused.headers['retry-after']).toBeDefined();
    }
    expect(await metric(app, failedLogins)).toBe(failedBefore);
    expect(await redisOf(app).hget(`auth:login:failures:${sha256Hex(user.email)}`, 'count')).toBeNull();
  });
});

describe('More requests than the process admits (integration)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool({ HTTP_MAX_IN_FLIGHT: '2', METRICS_TOKEN: E2E_METRICS_TOKEN }));
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  it('sheds the excess before doing any work for it, and keeps answering its probes', async () => {
    const users = await Promise.all(Array.from({ length: 6 }, () => createTestUser(app, { password })));

    const flood = loginMany(
      app,
      users.map(({ user }) => user.email),
    );
    const probe = await request(app.getHttpServer()).get('/health/live');
    const answers = await flood;

    expect(probe.status).toBe(200);
    expect(answers.filter(({ status }) => status === 200).length).toBeGreaterThanOrEqual(2);
    expect(answers.filter(({ status }) => status === 503).length).toBeGreaterThan(0);
    expect(await metric(app, /http_requests_shed_total\{method="POST"\} (\d+)/)).toBeGreaterThan(0);
  });
});

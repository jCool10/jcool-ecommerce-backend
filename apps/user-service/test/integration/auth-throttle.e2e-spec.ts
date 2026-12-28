import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PASSWORD_HASHER,
  type PasswordHasherPort,
} from '../../src/modules/user/application/ports/password-hasher.port';
import { createTestAppWithPool, redisOf, resetDatabaseBeforeEach } from '../setup/harness';
import { withRedisDown } from '../setup/redis-outage';

// Throttling is off in the default harness (every suite shares one loopback IP).
describe('Auth rate limiting (integration, real Redis)', () => {
  let app: INestApplication;
  let pool: Pool;

  const password = 'Password123!';
  const wrongPassword = 'WrongPassword9!';

  beforeAll(async () => {
    process.env.THROTTLE_ENABLED = 'true';
    ({ app, pool } = await createTestAppWithPool());
    // Counters outlive the app in this worker's Redis db.
    await redisOf(app).flushdb();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.THROTTLE_ENABLED;
  });

  resetDatabaseBeforeEach(() => pool);

  it('locks a brute-forced account without locking another on the same IP', async () => {
    const stamp = Date.now();
    const victim = `victim-${stamp}@throttle.local`;
    const bystander = `bystander-${stamp}@throttle.local`;

    await request(app.getHttpServer()).post('/auth/register').send({ email: victim, password }).expect(201);
    await request(app.getHttpServer()).post('/auth/register').send({ email: bystander, password }).expect(201);

    // The account tier allows 5 attempts per (IP, account).
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: victim, password: wrongPassword });
      expect(res.status).toBe(401);
    }

    const locked = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: victim, password: wrongPassword });
    expect(locked.status).toBe(429);

    // Keyed per account, so brute force cannot lock out everyone behind one NAT.
    const bystanderLogin = await request(app.getHttpServer()).post('/auth/login').send({ email: bystander, password });
    expect(bystanderLogin.status).toBe(200);
  });

  it('caps change-password guesses per account, not just per IP', async () => {
    const stamp = Date.now();
    const victim = `cp-victim-${stamp}@throttle.local`;
    const bystander = `cp-bystander-${stamp}@throttle.local`;
    const victimSession = await registerAndLogin(victim);
    const bystanderSession = await registerAndLogin(bystander);
    const change = (accessToken: string) =>
      request(app.getHttpServer())
        .post('/auth/change-password')
        .set({ Authorization: `Bearer ${accessToken}` })
        .send({ currentPassword: wrongPassword, newPassword: 'AnotherPassword1!' });

    // 5 per account is well under the 30 per IP, so only the account tier can stop the sixth.
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await change(victimSession)).status).toBe(401);
    }
    expect((await change(victimSession)).status).toBe(429);

    expect((await change(bystanderSession)).status).toBe(401);
  });

  // Last: the circuit it opens keeps this app counting in process for a while after Redis is back.
  it('still locks a brute-forced account while Redis is down, before any hashing', async () => {
    const victim = `outage-${Date.now()}@throttle.local`;
    await request(app.getHttpServer()).post('/auth/register').send({ email: victim, password }).expect(201);
    const verify = vi.spyOn(app.get<PasswordHasherPort>(PASSWORD_HASHER), 'verify');

    await withRedisDown(app, async () => {
      const guess = () =>
        request(app.getHttpServer()).post('/auth/login').send({ email: victim, password: wrongPassword });
      for (let attempt = 0; attempt < 5; attempt++) {
        expect((await guess()).status).toBe(401);
      }

      expect((await guess()).status).toBe(429);
    });
    expect(verify).toHaveBeenCalledTimes(5);
  });

  async function registerAndLogin(email: string): Promise<string> {
    await request(app.getHttpServer()).post('/auth/register').send({ email, password }).expect(201);
    const res = await request(app.getHttpServer()).post('/auth/login').send({ email, password }).expect(200);
    return res.body.accessToken as string;
  }
});

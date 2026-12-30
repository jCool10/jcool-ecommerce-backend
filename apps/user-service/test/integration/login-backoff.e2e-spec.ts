import type { INestApplication } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import request from 'supertest';
import { type MockInstance, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOGIN_BACKOFF, type LoginBackoffPort } from '../../src/modules/user/application/ports/login-backoff.port';
import { MAILER } from '../../src/modules/user/application/ports/mailer.port';
import {
  PASSWORD_HASHER,
  type PasswordHasherPort,
} from '../../src/modules/user/application/ports/password-hasher.port';
import { sha256Hex } from '../../src/modules/user/application/sha256-hex';
import { PasswordResetService } from '../../src/modules/user/application/services/password-reset.service';
import { FREE_ATTEMPTS } from '../../src/modules/user/infrastructure/redis-login-backoff';
import { RecordingMailer } from '../../src/modules/user/testing/recording-mailer.double';
import { authHeader } from '../setup/auth.helper';
import { createTestUser } from '../setup/fixtures/user.fixture';
import { closeAppAfterAll, createTestAppWithPool, redisOf, resetDatabaseBeforeEach } from '../setup/harness';
import { withRedisDown } from '../setup/redis-outage';

const HOME = '203.0.113.7';
const password = 'Password123!';
const wrong = 'WrongPassword9!';

let guesses = 0;
/** A new address per guess, which is what the request throttle cannot see through. */
const elsewhere = (): string => `198.51.${Math.floor(guesses / 250)}.${(guesses++ % 250) + 1}`;

describe('Login backoff per account (integration, real Redis)', () => {
  let app: INestApplication;
  let pool: Pool;
  let redis: Redis;
  let verify: MockInstance<PasswordHasherPort['verify']>;
  const mailer = new RecordingMailer();

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool({ TRUST_PROXY: '1' }, [{ provide: MAILER, useValue: mailer }]));
    redis = redisOf(app);
    verify = vi.spyOn(app.get<PasswordHasherPort>(PASSWORD_HASHER), 'verify');
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  beforeEach(async () => {
    await redis.flushdb();
    verify.mockClear();
  });

  const login = (email: string, attempt: string, ip = elsewhere()): Promise<request.Response> =>
    request(app.getHttpServer())
      .post('/auth/login')
      .set('X-Forwarded-For', ip)
      .send({ email, password: attempt })
      .then((res) => res);

  const guess = async (email: string, times: number): Promise<number[]> => {
    const statuses: number[] = [];
    for (let i = 0; i < times; i++) statuses.push((await login(email, wrong)).status);
    return statuses;
  };

  /** Moves the account's wait into the past, as if it had been sat out. */
  const waitOut = (email: string) => redis.hset(`auth:login:failures:${sha256Hex(email)}`, 'until', 0);

  it('hashes no more than the allowed guesses of a hundred sent at once', async () => {
    const { user } = await createTestUser(app, { password });

    const answers = await Promise.all(Array.from({ length: 100 }, () => login(user.email, wrong)));

    expect(verify).toHaveBeenCalledTimes(FREE_ATTEMPTS);
    expect(answers.filter(({ status }) => status === 401)).toHaveLength(FREE_ATTEMPTS);
    expect(answers.filter(({ status }) => status === 429)).toHaveLength(100 - FREE_ATTEMPTS);
  });

  it('answers an address nobody owns exactly as it answers an account', async () => {
    const { user } = await createTestUser(app, { password });
    const refusal = async (email: string) => {
      const statuses = await guess(email, FREE_ATTEMPTS + 1);
      const { body, headers } = await login(email, wrong);
      return { statuses, message: (body as { message: string }).message, waits: Number(headers['retry-after']) > 0 };
    };

    const [known, unknown] = [await refusal(user.email), await refusal('nobody@test.local')];

    expect(known.statuses).toEqual([...(new Array(FREE_ATTEMPTS).fill(401) as number[]), 429]);
    expect(known.waits).toBe(true);
    expect(unknown).toEqual(known);
  });

  it('allows one attempt after each wait, and makes the next wait longer, up to a quarter of an hour', async () => {
    const { user } = await createTestUser(app, { password });
    await guess(user.email, FREE_ATTEMPTS);

    const waits: number[] = [];
    for (let round = 0; round < 7; round++) {
      waits.push(Number((await login(user.email, wrong)).headers['retry-after']));
      await waitOut(user.email);
      expect((await login(user.email, wrong)).status).toBe(401);
    }

    expect(waits).toEqual([30, 60, 120, 240, 480, 900, 900]);
  });

  it('refuses the right password too while an account waits, except from a network it is known on', async () => {
    const { user } = await createTestUser(app, { password });
    expect((await login(user.email, password, HOME)).status).toBe(200);

    await guess(user.email, FREE_ATTEMPTS);

    expect((await login(user.email, password)).status).toBe(429);
    expect((await login(user.email, password, HOME)).status).toBe(200);
  });

  it('forgets the failures on a right password', async () => {
    const { user } = await createTestUser(app, { password });
    await guess(user.email, FREE_ATTEMPTS - 1);

    expect((await login(user.email, password)).status).toBe(200);

    expect(await guess(user.email, FREE_ATTEMPTS)).toEqual(new Array(FREE_ATTEMPTS).fill(401));
  });

  it('lets the owner in from where they reset the password, and no longer from where they were known', async () => {
    const { user } = await createTestUser(app, { password });
    expect((await login(user.email, password, HOME)).status).toBe(200);
    await guess(user.email, FREE_ATTEMPTS);
    await app.get(PasswordResetService).issueAndSend(user);
    const [away, newPassword] = ['192.0.2.44', 'NewPassword456!'];

    await request(app.getHttpServer())
      .post('/auth/reset-password')
      .set('X-Forwarded-For', away)
      .send({ token: mailer.resets.at(-1)!.token, password: newPassword })
      .expect(204);
    await guess(user.email, FREE_ATTEMPTS);

    expect((await login(user.email, newPassword, HOME)).status).toBe(429);
    expect((await login(user.email, newPassword, away)).status).toBe(200);
  });

  it('forgets the networks known under the old password when it is changed', async () => {
    const { user, accessToken } = await createTestUser(app, { password });
    const [thief, newPassword] = ['192.0.2.66', 'NewPassword456!'];
    expect((await login(user.email, password, thief)).status).toBe(200);

    await request(app.getHttpServer())
      .post('/auth/change-password')
      .set(authHeader(accessToken))
      .set('X-Forwarded-For', HOME)
      .send({ currentPassword: password, newPassword })
      .expect(204);
    await guess(user.email, FREE_ATTEMPTS);

    expect((await login(user.email, wrong, thief)).status).toBe(429);
    expect((await login(user.email, newPassword, HOME)).status).toBe(200);
  });

  it('gives an attempt back whole, the wait it started included', async () => {
    const backoff = app.get<LoginBackoffPort>(LOGIN_BACKOFF);
    const attempt = { email: 'refund@test.local', ip: HOME };
    const key = `auth:login:failures:${sha256Hex(attempt.email)}`;

    await backoff.admit(attempt);
    await backoff.refund(attempt.email);
    expect(await redis.exists(key)).toBe(0);

    for (let i = 0; i < FREE_ATTEMPTS; i++) await backoff.admit(attempt);
    expect(await backoff.admit(attempt)).toMatchObject({ allowed: false });
    await backoff.refund(attempt.email);

    expect(await redis.hget(key, 'count')).toBe(String(FREE_ATTEMPTS - 1));
    expect(await backoff.admit(attempt)).toEqual({ allowed: true, counted: true });
  });

  it('stores neither the address nor the network in the clear', async () => {
    const { user } = await createTestUser(app, { password });
    await login(user.email, password, HOME);
    await login(user.email, wrong);

    const keys = await redis.keys('auth:login:*');
    const stored = [
      ...keys,
      ...(
        await Promise.all(keys.filter((key) => key.includes('networks')).map((key) => redis.zrange(key, '0', '-1')))
      ).flat(),
    ].join(' ');

    expect(keys).toHaveLength(2);
    expect(stored).not.toContain(user.email);
    expect(stored).not.toContain(HOME);
  });

  // Last: the circuit it opens stays open for a while after Redis is back.
  it('lets logins through while Redis is down', async () => {
    const { user } = await createTestUser(app, { password });

    await withRedisDown(app, async () => {
      expect((await login(user.email, password)).status).toBe(200);
      expect(await guess(user.email, FREE_ATTEMPTS + 1)).toEqual(new Array(FREE_ATTEMPTS + 1).fill(401));
    });
  });
});

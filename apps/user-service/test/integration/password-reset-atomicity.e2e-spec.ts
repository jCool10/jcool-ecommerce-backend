import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  PASSWORD_HASHER,
  type PasswordHasherPort,
} from '../../src/modules/user/application/ports/password-hasher.port';
import {
  PASSWORD_RESET_TOKEN_REPOSITORY,
  type PasswordResetTokenRepositoryPort,
} from '../../src/modules/user/application/ports/password-reset-token-repository.port';
import { sha256Hex } from '../../src/modules/user/application/sha256-hex';
import { authHeader } from '../setup/auth.helper';
import { whileUserUpdatesFail } from '../setup/failing-user-update.helper';
import { createTestUser, type TestUser } from '../setup/fixtures/user.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';
import { waitForLockWaiters } from '../setup/lock-waiters.helper';
import { storedEpoch } from '../setup/session-epoch.helper';
import { inProcessIdGenerator } from '../setup/test-app.factory';

const RACE_ROUNDS = 50;
const RACE_TIMEOUT_MS = 120_000;

describe('Password reset commits whole or not at all (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let resetTokens: PasswordResetTokenRepositoryPort;

  const resetTo = 'ResetPassword456!';
  const changeTo = 'ChangedPassword789!';

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
    resetTokens = app.get<PasswordResetTokenRepositoryPort>(PASSWORD_RESET_TOKEN_REPOSITORY);
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  // Straight into the table: an account gets one link in five minutes, and several here must be live at once.
  async function issueResetToken({ user }: TestUser): Promise<string> {
    const raw = randomBytes(32).toString('base64url');
    const [id] = await inProcessIdGenerator.mint();
    await pool.query(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 hour')`,
      [id, user.id, sha256Hex(raw)],
    );
    return raw;
  }

  // Resolved, not the bare supertest `Test`, which sends nothing until something subscribes.
  const reset = (token: string, password = resetTo): Promise<number> =>
    request(app.getHttpServer())
      .post('/auth/reset-password')
      .send({ token, password })
      .then((res) => res.status);

  const change = ({ accessToken, password }: TestUser): Promise<number> =>
    request(app.getHttpServer())
      .post('/auth/change-password')
      .set(authHeader(accessToken))
      .send({ currentPassword: password, newPassword: changeTo })
      .then((res) => res.status);

  const login = ({ user }: TestUser, password: string): Promise<number> =>
    request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: user.email, password })
      .then((res) => res.status);

  it('a reset link sent before a password change stops working', async () => {
    const subject = await createTestUser(app);
    const link = await issueResetToken(subject);

    expect(await change(subject)).toBe(204);

    expect(await reset(link)).toBe(400);
    expect(await login(subject, changeTo)).toBe(200);
    expect(await login(subject, resetTo)).toBe(401);
  });

  it('a reset cancels the other links of that user and leaves those of anyone else', async () => {
    const [subject, bystander] = [await createTestUser(app), await createTestUser(app)];
    const [used, spare] = [await issueResetToken(subject), await issueResetToken(subject)];
    const theirs = await issueResetToken(bystander);

    expect(await reset(used)).toBe(204);

    expect(await reset(spare, changeTo)).toBe(400);
    expect(await login(subject, resetTo)).toBe(200);
    expect(await reset(theirs)).toBe(204);
  });

  it('logging out everywhere keeps a reset link usable', async () => {
    const subject = await createTestUser(app);
    const link = await issueResetToken(subject);

    await request(app.getHttpServer()).post('/auth/logout-all').set(authHeader(subject.accessToken)).expect(204);

    expect(await reset(link)).toBe(204);
  });

  it('a reset that cannot store the new password leaves its link usable', async () => {
    const subject = await createTestUser(app);
    const link = await issueResetToken(subject);

    expect(await whileUserUpdatesFail(pool, 'password_hash', () => reset(link))).toBe(500);

    expect(await login(subject, subject.password)).toBe(200);
    expect(await reset(link)).toBe(204);
    expect(await login(subject, resetTo)).toBe(200);
  });

  it('two concurrent resets with one link let exactly one through', async () => {
    const subject = await createTestUser(app);
    const link = await issueResetToken(subject);
    const passwords = [resetTo, changeTo];

    const statuses = await Promise.all(passwords.map((password) => reset(link, password)));

    expect([...statuses].sort()).toEqual([204, 400]);
    const winner = statuses.indexOf(204);
    expect(await login(subject, passwords[winner])).toBe(200);
    expect(await login(subject, passwords[1 - winner])).toBe(401);
    expect(await storedEpoch(pool, subject.user.id)).toBe(1);
  });

  // Not waiting for the reset, it would find `spare` fresh, send nothing, and see it cancelled a moment later.
  it('a link asked for while a reset is in flight is issued after it, and works', async () => {
    const subject = await createTestUser(app);
    const spare = await issueResetToken(subject);
    const link = await issueResetToken(subject);
    const holder = await pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [subject.user.id]);

    let outcomes: Promise<[number, boolean]>;
    try {
      const resetting = reset(link);
      await waitForLockWaiters(pool, 1); // the reset has spent its link and is parked on the users row
      const newest = {
        userId: subject.user.id,
        tokenHash: sha256Hex('newest'),
        expiresAt: new Date(Date.now() + 3_600_000),
      };
      outcomes = Promise.all([resetting, resetTokens.issue(newest)]);
      await waitForLockWaiters(pool, 2);
    } finally {
      await holder.query('COMMIT');
      holder.release();
    }

    expect(await outcomes).toEqual([204, true]);
    expect(await reset(spare)).toBe(400);
    expect(await reset('newest', changeTo)).toBe(204);
  });

  // A flow that locks token rows before the user can deadlock here, which surfaces as a 500.
  it(
    'a reset and a password change race without deadlock, and exactly one password wins',
    async () => {
      const hasher = app.get<PasswordHasherPort>(PASSWORD_HASHER);
      const startedHash = Date.now();
      await hasher.hash(resetTo);
      const hashMs = Date.now() - startedHash;
      const winners = new Set<string>();

      for (let round = 0; round < RACE_ROUNDS; round++) {
        const subject = await createTestUser(app);
        await issueResetToken(subject);
        const link = await issueResetToken(subject);

        // The change also verifies the old password; without a head start the reset always wins.
        const [resetStatus, changeStatus] = await Promise.all([
          sleep((round % 3) * hashMs).then(() => reset(link)),
          change(subject),
        ]);

        const resetWon = resetStatus === 204;
        winners.add(resetWon ? 'reset' : 'change');
        expect([resetStatus, changeStatus]).toEqual(resetWon ? [204, 401] : [400, 204]);
        const { rows } = await pool.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [
          subject.user.id,
        ]);
        expect(await hasher.verify(rows[0].password_hash, resetWon ? resetTo : changeTo)).toBe(true);
      }
      expect(winners.size).toBe(2);
    },
    RACE_TIMEOUT_MS,
  );
});

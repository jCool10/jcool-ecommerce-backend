import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { MAILER } from '../../src/modules/user/application/ports/mailer.port';
import { EmailVerificationService } from '../../src/modules/user/application/services/email-verification.service';
import { PasswordResetService } from '../../src/modules/user/application/services/password-reset.service';
import { RecordingMailer } from '../../src/modules/user/testing/recording-mailer.double';
import { whileUserUpdatesFail } from '../setup/failing-user-update.helper';
import { createTestUser } from '../setup/fixtures/user.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';

const ROUNDS = 10;

describe('Tokens behind the mailed links (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  const mailer = new RecordingMailer();

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool({}, [{ provide: MAILER, useValue: mailer }]));
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  const post = async (path: string, body: object): Promise<number> =>
    (await request(app.getHttpServer()).post(path).send(body)).status;

  const verifiedAt = async (userId: string): Promise<Date | null> => {
    const { rows } = await pool.query<{ at: Date | null }>('SELECT email_verified_at AS at FROM users WHERE id = $1', [
      userId,
    ]);
    return rows[0].at;
  };

  // Each used to store its token and then cancel every other one, so both mails could arrive dead.
  it.each([
    [
      'password reset',
      'password_reset_tokens',
      (user: { id: string; email: string }) => app.get(PasswordResetService).issueAndSend(user),
    ],
    [
      'email verification',
      'email_verification_tokens',
      (user: { id: string; email: string }) => app.get(EmailVerificationService).issueAndSend(user),
    ],
  ])('leaves exactly one live link when two %s requests race', async (_name, table, issue) => {
    const live: number[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const { user } = await createTestUser(app);
      await Promise.all([issue(user), issue(user)]);
      const { rows } = await pool.query<{ live: number }>(
        `SELECT count(*)::int AS live FROM ${table} WHERE user_id = $1 AND consumed_at IS NULL`,
        [user.id],
      );
      live.push(rows[0].live);
    }

    expect(live).toEqual(new Array(ROUNDS).fill(1));
  });

  const resetWith = (token: string): Promise<number> =>
    post('/auth/reset-password', { token, password: 'NewPassword456!' });

  it('mails one reset link however often it is asked for, and leaves that one working', async () => {
    const { user } = await createTestUser(app);
    const mailed = mailer.resets.length;

    for (let i = 0; i < 3; i++) await app.get(PasswordResetService).issueAndSend(user);

    expect(mailer.resets).toHaveLength(mailed + 1);
    expect(await resetWith(mailer.resets.at(-1)!.token)).toBe(204);
  });

  it('leaves an older reset link working when a newer one is sent, until one of them is used', async () => {
    const { user } = await createTestUser(app);
    await app.get(PasswordResetService).issueAndSend(user);
    await pool.query(`UPDATE password_reset_tokens SET created_at = created_at - interval '6 minutes'`);
    await app.get(PasswordResetService).issueAndSend(user);
    const [older, newer] = mailer.resets.slice(-2).map(({ token }) => token);

    expect(older).not.toBe(newer);
    expect(await resetWith(older)).toBe(204);
    expect(await resetWith(newer)).toBe(400);
  });

  it('keeps a verification link usable when the account could not be marked verified', async () => {
    const { user } = await createTestUser(app);
    await app.get(EmailVerificationService).issueAndSend(user);
    const { token } = mailer.verifications.at(-1)!;

    expect(await whileUserUpdatesFail(pool, 'email_verified_at', () => post('/auth/verify-email', { token }))).toBe(
      500,
    );
    expect(await verifiedAt(user.id)).toBeNull();

    expect(await post('/auth/verify-email', { token })).toBe(204);
    expect(await verifiedAt(user.id)).not.toBeNull();
    expect(await post('/auth/verify-email', { token })).toBe(400);
  });

  it('keeps the date of the first verification', async () => {
    const { user } = await createTestUser(app, { emailVerified: true });
    const first = await verifiedAt(user.id);
    await app.get(EmailVerificationService).issueAndSend(user);

    expect(await post('/auth/verify-email', { token: mailer.verifications.at(-1)!.token })).toBe(204);

    expect(await verifiedAt(user.id)).toEqual(first);
  });
});

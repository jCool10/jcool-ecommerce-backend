import { BadRequestException } from '@nestjs/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { useFakeClock } from '@jcool/testing/fake-clock';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { sha256Hex } from '..';
import { User } from '../../domain/entities/user.entity';
import { FakeLoginBackoff } from '../../testing/login-backoff.double';
import { PlainPasswordHasher } from '../../testing/plain-password-hasher.double';
import { RecordingAuthAudit } from '../../testing/recording-auth-audit.double';
import { RecordingMailer } from '../../testing/recording-mailer.double';
import { FakeRefreshTokenRepository } from '../../testing/refresh-token-repository.double';
import { FakeSessionEpochPublisher } from '../../testing/session-epoch.double';
import { FakePasswordResetTokenRepository } from '../../testing/single-use-token-repository.double';
import { RecordingTokenDenylist } from '../../testing/token-denylist.double';
import { FakeUserRepository } from '../../testing/user-repository.double';
import { PasswordResetService } from './password-reset.service';
import { SessionService } from './session.service';

const NOW = new Date('2026-09-24T08:00:00.000Z');
const TTL_MS = 60 * 60 * 1000;
const IP = '203.0.113.7';

describe('PasswordResetService', () => {
  useFakeClock(NOW);

  let log: string[];
  let tokens: FakePasswordResetTokenRepository;
  let hasher: PlainPasswordHasher;
  let refreshTokens: FakeRefreshTokenRepository;
  let publisher: FakeSessionEpochPublisher;
  let mailer: RecordingMailer;
  let audit: RecordingAuthAudit;
  let users: FakeUserRepository;
  let backoff: FakeLoginBackoff;
  let service: PasswordResetService;

  beforeEach(() => {
    log = [];
    users = new FakeUserRepository();
    backoff = new FakeLoginBackoff();
    tokens = new FakePasswordResetTokenRepository();
    hasher = new PlainPasswordHasher();
    refreshTokens = new FakeRefreshTokenRepository(log);
    publisher = new FakeSessionEpochPublisher(log);
    mailer = new RecordingMailer();
    audit = new RecordingAuthAudit();
    service = new PasswordResetService(
      tokens,
      hasher,
      new SessionService(
        refreshTokens,
        publisher,
        new RecordingTokenDenylist(log),
        fakeConfigService({ 'auth.jwtAccessTtl': '5m' }),
      ),
      mailer,
      audit,
      users,
      backoff,
      fakeConfigService({ 'auth.passwordResetTtl': '1h' }),
    );
  });

  describe('issueAndSend', () => {
    it('stores only the hash, mails the raw token and audits', async () => {
      await service.issueAndSend({ id: 'u1', email: 'user@test.local' });

      const [emailed] = mailer.resets;
      expect(mailer.resets).toEqual([{ to: 'user@test.local', token: expect.any(String) as string }]);
      expect(tokens.issued).toEqual([
        { userId: 'u1', tokenHash: sha256Hex(emailed.token), expiresAt: new Date(NOW.getTime() + TTL_MS) },
      ]);
      expect(audit.records).toEqual([
        { event: 'password.reset_requested', outcome: 'success', userId: 'u1', email: 'user@test.local' },
      ]);
    });

    it('mails nothing while an earlier link is still fresh', async () => {
      tokens.recentlyIssued = true;

      await service.issueAndSend({ id: 'u1', email: 'user@test.local' });

      expect(mailer.resets).toHaveLength(0);
      expect(audit.records).toHaveLength(0);
    });

    it('mails nothing when the token could not be stored', async () => {
      tokens.issueError = new Error('id service unavailable');

      await expect(service.issueAndSend({ id: 'u1', email: 'user@test.local' })).rejects.toThrow(
        'id service unavailable',
      );
      expect(mailer.resets).toHaveLength(0);
    });
  });

  describe('reset', () => {
    beforeEach(() => {
      users.user = User.create({
        id: 'u7',
        email: 'user@test.local',
        passwordHash: 'hashed:old-password',
        role: 'CUSTOMER',
        createdAt: NOW,
        updatedAt: NOW,
      });
    });

    it('lets the owner log in again from where they reset, even while the account is being guessed', async () => {
      tokens.redeemableBy = 'u7';

      await service.reset('raw-token', 'new-password', IP);

      expect(backoff.calls).toEqual([['passwordReplaced', { email: 'user@test.local', ip: IP }]]);
    });

    it('spends the token and stores the new hash in one write, then publishes', async () => {
      tokens.redeemableBy = 'u7';

      await expect(service.reset('raw-token', 'new-password', IP)).resolves.toEqual({ userId: 'u7' });

      const tokenHash = sha256Hex('raw-token');
      expect(tokens.lookedUpHash).toBe(tokenHash);
      expect(refreshTokens.redemptions).toEqual([{ tokenHash, userId: 'u7', newPasswordHash: 'hashed:new-password' }]);
      expect(publisher.published.get('u7')).toBe(1);
      expect(log).toEqual(['redeemPasswordReset', 'publish']);
    });

    it('answers 400 for a token that is not live, before hashing anything', async () => {
      tokens.redeemableBy = null;

      await expect(service.reset('bad', 'new-password', IP)).rejects.toBeInstanceOf(BadRequestException);

      expect(hasher.hashCalls).toBe(0);
      expect(log).toEqual([]);
      expect(backoff.calls).toEqual([]);
    });

    it('answers the same 400 when the token is spent between the lookup and the write', async () => {
      const refusal = (): Promise<unknown> =>
        service.reset('raw-token', 'new-password', IP).catch((error: unknown) => error);
      const notLive = await refusal();
      tokens.redeemableBy = 'u7';
      refreshTokens.redeemEpoch = null;

      const lostRace = await refusal();

      expect(lostRace).toBeInstanceOf(BadRequestException);
      expect((lostRace as Error).message).toBe((notLive as Error).message);
      expect(log).toEqual(['redeemPasswordReset']);
    });
  });
});

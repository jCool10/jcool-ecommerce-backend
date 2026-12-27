import { BadRequestException } from '@nestjs/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { useFakeClock } from '@jcool/testing/fake-clock';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { sha256Hex } from '..';
import { PlainPasswordHasher } from '../../testing/plain-password-hasher.double';
import { RecordingAuthAudit } from '../../testing/recording-auth-audit.double';
import { RecordingMailer } from '../../testing/recording-mailer.double';
import { FakeRefreshTokenRepository } from '../../testing/refresh-token-repository.double';
import { FakeSessionEpochPublisher } from '../../testing/session-epoch.double';
import { FakeSingleUseTokenRepository } from '../../testing/single-use-token-repository.double';
import { PasswordResetService } from './password-reset.service';
import { SessionService } from './session.service';

const NOW = new Date('2026-09-24T08:00:00.000Z');
const TTL_MS = 60 * 60 * 1000;

describe('PasswordResetService', () => {
  useFakeClock(NOW);

  let log: string[];
  let tokens: FakeSingleUseTokenRepository;
  let hasher: PlainPasswordHasher;
  let refreshTokens: FakeRefreshTokenRepository;
  let publisher: FakeSessionEpochPublisher;
  let mailer: RecordingMailer;
  let audit: RecordingAuthAudit;
  let service: PasswordResetService;

  beforeEach(() => {
    log = [];
    tokens = new FakeSingleUseTokenRepository();
    hasher = new PlainPasswordHasher();
    refreshTokens = new FakeRefreshTokenRepository(log);
    publisher = new FakeSessionEpochPublisher(log);
    mailer = new RecordingMailer();
    audit = new RecordingAuthAudit();
    service = new PasswordResetService(
      tokens,
      hasher,
      new SessionService(refreshTokens, publisher),
      mailer,
      audit,
      fakeConfigService({ 'auth.passwordResetTtl': '1h' }),
    );
  });

  describe('issueAndSend', () => {
    it('stores only the hash, supersedes older tokens, mails the raw token and audits', async () => {
      await service.issueAndSend({ id: 'u1', email: 'user@test.local' });

      const [emailed] = mailer.resets;
      expect(mailer.resets).toEqual([{ to: 'user@test.local', token: expect.any(String) as string }]);
      expect(tokens.created).toEqual([
        { userId: 'u1', tokenHash: sha256Hex(emailed.token), expiresAt: new Date(NOW.getTime() + TTL_MS) },
      ]);
      expect(tokens.superseded).toEqual([{ userId: 'u1', keptHash: sha256Hex(emailed.token), afterCreates: 1 }]);
      expect(audit.records).toEqual([
        { event: 'password.reset_requested', outcome: 'success', userId: 'u1', email: 'user@test.local' },
      ]);
    });

    // Creating mints an id remotely; a failure there must not cost the user the link they hold.
    it('leaves the live tokens alone when the new one cannot be created', async () => {
      tokens.createError = new Error('id service unavailable');

      await expect(service.issueAndSend({ id: 'u1', email: 'user@test.local' })).rejects.toThrow(
        'id service unavailable',
      );
      expect(tokens.superseded).toHaveLength(0);
      expect(mailer.resets).toHaveLength(0);
    });
  });

  describe('reset', () => {
    it('spends the token and stores the new hash in one write, then publishes', async () => {
      tokens.redeemableBy = 'u7';

      await expect(service.reset('raw-token', 'new-password')).resolves.toEqual({ userId: 'u7' });

      const tokenHash = sha256Hex('raw-token');
      expect(tokens.lookedUpHash).toBe(tokenHash);
      expect(refreshTokens.redemptions).toEqual([{ tokenHash, userId: 'u7', newPasswordHash: 'hashed:new-password' }]);
      expect(publisher.published.get('u7')).toBe(1);
      expect(log).toEqual(['redeemPasswordReset', 'publish']);
    });

    it('answers 400 for a token that is not live, before hashing anything', async () => {
      tokens.redeemableBy = null;

      await expect(service.reset('bad', 'new-password')).rejects.toBeInstanceOf(BadRequestException);

      expect(hasher.hashCalls).toBe(0);
      expect(log).toEqual([]);
    });

    it('answers the same 400 when the token is spent between the lookup and the write', async () => {
      const refusal = (): Promise<unknown> =>
        service.reset('raw-token', 'new-password').catch((error: unknown) => error);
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

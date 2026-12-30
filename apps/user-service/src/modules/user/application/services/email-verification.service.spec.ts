import { BadRequestException } from '@nestjs/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { useFakeClock } from '@jcool/testing/fake-clock';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { sha256Hex } from '..';
import { RecordingAuthAudit } from '../../testing/recording-auth-audit.double';
import { RecordingMailer } from '../../testing/recording-mailer.double';
import { FakeEmailVerificationTokenRepository } from '../../testing/single-use-token-repository.double';
import { EmailVerificationService } from './email-verification.service';

const NOW = new Date('2026-09-24T08:00:00.000Z');
const TTL_MS = 24 * 60 * 60 * 1000;

describe('EmailVerificationService', () => {
  useFakeClock(NOW);

  let tokens: FakeEmailVerificationTokenRepository;
  let mailer: RecordingMailer;
  let audit: RecordingAuthAudit;
  let service: EmailVerificationService;

  beforeEach(() => {
    tokens = new FakeEmailVerificationTokenRepository();
    mailer = new RecordingMailer();
    audit = new RecordingAuthAudit();
    service = new EmailVerificationService(
      tokens,
      mailer,
      audit,
      fakeConfigService({ 'auth.emailVerificationTtl': '24h' }),
    );
  });

  describe('issueAndSend', () => {
    it('stores only the hash, mails the raw token and audits', async () => {
      await service.issueAndSend({ id: 'u1', email: 'user@test.local' });

      const [emailed] = mailer.verifications;
      expect(mailer.verifications).toEqual([{ to: 'user@test.local', token: expect.any(String) as string }]);
      expect(tokens.issued).toEqual([
        { userId: 'u1', tokenHash: sha256Hex(emailed.token), expiresAt: new Date(NOW.getTime() + TTL_MS) },
      ]);
      expect(audit.records).toEqual([
        { event: 'email.verification_sent', outcome: 'success', userId: 'u1', email: 'user@test.local' },
      ]);
    });

    it('mails nothing when the token could not be stored', async () => {
      tokens.issueError = new Error('id service unavailable');

      await expect(service.issueAndSend({ id: 'u1', email: 'user@test.local' })).rejects.toThrow(
        'id service unavailable',
      );
      expect(mailer.verifications).toHaveLength(0);
    });
  });

  describe('verify', () => {
    it('redeems the hash of the token and answers with its owner', async () => {
      tokens.redeemableBy = 'u1';

      await expect(service.verify('raw-token')).resolves.toEqual({ userId: 'u1' });
      expect(tokens.redeemedHash).toBe(sha256Hex('raw-token'));
    });

    it('answers 400 for a token that is not live', async () => {
      await expect(service.verify('bad')).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});

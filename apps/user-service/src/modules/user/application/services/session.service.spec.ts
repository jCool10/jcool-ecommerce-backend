import { beforeEach, describe, expect, it } from 'vitest';
import { useFakeClock } from '@jcool/testing/fake-clock';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { FakeRefreshTokenRepository } from '../../testing/refresh-token-repository.double';
import { FakeSessionEpochPublisher } from '../../testing/session-epoch.double';
import { RecordingTokenDenylist } from '../../testing/token-denylist.double';
import { SessionEpochNotPublishedError } from '../ports';
import { SessionService } from './session.service';

const NOW = new Date('2026-09-24T08:00:00.000Z');

describe('SessionService', () => {
  useFakeClock(NOW);

  let log: string[];
  let denylist: RecordingTokenDenylist;
  let refreshTokens: FakeRefreshTokenRepository;
  let publisher: FakeSessionEpochPublisher;
  let service: SessionService;

  beforeEach(() => {
    log = [];
    refreshTokens = new FakeRefreshTokenRepository(log);
    publisher = new FakeSessionEpochPublisher(log);
    denylist = new RecordingTokenDenylist(log);
    service = new SessionService(refreshTokens, publisher, denylist, fakeConfigService({ 'auth.jwtAccessTtl': '5m' }));
  });

  describe('revokeSession', () => {
    // Six minutes: the five a token lives, and one for a refresh that signs just after the revoke.
    it('revokes the family, then blocks its access tokens for as long as one could live', async () => {
      await expect(service.revokeSession('u1', 'fam1')).resolves.toBe(true);

      expect(log).toEqual(['revokeFamily', 'denylistSession']);
      expect(denylist.sessions).toEqual(new Map([['fam1', new Date(NOW.getTime() + 6 * 60_000)]]));
    });

    it("blocks nothing for a session that is not the user's", async () => {
      refreshTokens.familyRevoked = false;

      await expect(service.revokeSession('u1', 'fam1')).resolves.toBe(false);

      expect(log).toEqual(['revokeFamily']);
    });

    it('surfaces a failed block after the revoke', async () => {
      denylist.failSessions = true;

      await expect(service.revokeSession('u1', 'fam1')).rejects.toThrow('Connection is closed.');
      expect(log).toEqual(['revokeFamily', 'denylistSession']);
    });
  });

  describe('revokeAll', () => {
    it('revokes every session in one repository write, then publishes the epoch it committed', async () => {
      refreshTokens.revokeAllEpoch = 4;

      await service.revokeAll('u1');

      expect(refreshTokens.revokedAll).toEqual([{ userId: 'u1' }]);
      expect(publisher.published.get('u1')).toBe(4);
      expect(log).toEqual(['revokeAllForUser', 'publish']);
    });

    it('publishes nothing for a missing user', async () => {
      refreshTokens.revokeAllEpoch = null;

      await service.revokeAll('gone');

      expect(log).toEqual(['revokeAllForUser']);
    });
  });

  describe('replacePassword', () => {
    const replacement = { newPasswordHash: 'hashed:new-password', verifiedPasswordHash: 'hashed:old-pw' };

    it('stores the new hash in the write that revokes every session, then publishes', async () => {
      refreshTokens.revokeAllEpoch = 2;

      await expect(service.replacePassword('u1', replacement)).resolves.toBe(true);

      expect(refreshTokens.revokedAll).toEqual([{ userId: 'u1', ...replacement }]);
      expect(publisher.published.get('u1')).toBe(2);
      expect(log).toEqual(['revokeAllForUser', 'publish']);
    });

    // The change is committed by then; only the publish is left for the reconciler.
    it('surfaces a failed publish after the write as SessionEpochNotPublishedError', async () => {
      refreshTokens.revokeAllEpoch = 3;
      publisher.failFor.add('u1');

      const failure = service.replacePassword('u1', replacement);

      await expect(failure).rejects.toBeInstanceOf(SessionEpochNotPublishedError);
      await expect(failure).rejects.toMatchObject({ userId: 'u1', epoch: 3 });
      expect(log).toEqual(['revokeAllForUser', 'publish']);
    });

    it('reports nothing written and publishes nothing when the repository wrote nothing', async () => {
      refreshTokens.revokeAllEpoch = null;

      await expect(service.replacePassword('u1', replacement)).resolves.toBe(false);

      expect(log).toEqual(['revokeAllForUser']);
    });
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { hashRefreshToken } from '..';
import { FakeRefreshTokenRepository } from '../../testing/refresh-token-repository.double';
import { FakeSessionEpochPublisher } from '../../testing/session-epoch.double';
import { RecordingTokenDenylist } from '../../testing/token-denylist.double';
import type { LiveAccessToken } from '../ports';
import { SessionService } from '../services';
import { LogoutUserUseCase } from './logout-user.use-case';

describe('LogoutUserUseCase', () => {
  const exp = 1_700_000_000;
  let refreshTokens: FakeRefreshTokenRepository;
  let denylist: RecordingTokenDenylist;

  const logoutWith = (live: LiveAccessToken | null): LogoutUserUseCase =>
    new LogoutUserUseCase(
      refreshTokens,
      denylist,
      { readLive: () => Promise.resolve(live) },
      new SessionService(
        refreshTokens,
        new FakeSessionEpochPublisher(),
        denylist,
        fakeConfigService({ 'auth.jwtAccessTtl': '5m' }),
      ),
    );

  beforeEach(() => {
    refreshTokens = new FakeRefreshTokenRepository();
    denylist = new RecordingTokenDenylist();
  });

  it("ends the refresh token's whole session and denylists a live access token until its exp", async () => {
    refreshTokens.owner = { userId: 'u1', familyId: 'fam1', rotatable: true };

    const result = await logoutWith({ jti: 'j1', exp }).execute({
      rawRefreshToken: 'raw-refresh-token',
      rawAccessToken: 'access',
    });

    expect(result).toEqual({ userId: 'u1' });
    // `exp` is epoch seconds.
    expect(denylist.tokens).toEqual(new Map([['j1', new Date(exp * 1000)]]));
    expect(refreshTokens.revokedFamilies).toEqual([{ userId: 'u1', familyId: 'fam1' }]);
    expect([...denylist.sessions.keys()]).toEqual(['fam1']);
  });

  it('still ends the session when the access token has expired', async () => {
    refreshTokens.owner = { userId: 'u1', familyId: 'fam1', rotatable: true };

    await logoutWith(null).execute({ rawRefreshToken: 'raw-refresh-token', rawAccessToken: 'expired' });

    expect(denylist.tokens.size).toBe(0);
    expect(refreshTokens.revokedFamilies).toEqual([{ userId: 'u1', familyId: 'fam1' }]);
  });

  it('is a silent no-op for a refresh token nobody owns, and with no access token', async () => {
    const result = await logoutWith(null).execute({ rawRefreshToken: 'unknown' });

    expect(result).toEqual({ userId: null });
    expect(refreshTokens.revokedFamilies).toEqual([]);
    expect(denylist.tokens.size + denylist.sessions.size).toBe(0);
  });

  it('looks the session up by the hash of the cookie, never the raw value', async () => {
    await logoutWith(null).execute({ rawRefreshToken: 'raw-refresh-token' });

    expect(refreshTokens.lookedUp).toEqual([hashRefreshToken('raw-refresh-token')]);
  });

  // A non-string cookie value (cookie-parser's `j:` JSON decoding) makes hashing throw; that must
  // surface before any write starts, or its promise is left unhandled.
  it('writes nothing when the refresh token cannot be hashed', async () => {
    await expect(
      logoutWith({ jti: 'j1', exp }).execute({
        rawRefreshToken: {} as unknown as string,
        rawAccessToken: 'access',
      }),
    ).rejects.toThrow();

    expect(denylist.tokens.size).toBe(0);
    expect(refreshTokens.revokedFamilies).toEqual([]);
  });
});

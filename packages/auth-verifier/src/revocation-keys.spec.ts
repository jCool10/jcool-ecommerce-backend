import {
  SESSION_DENYLIST_KEY_PREFIX,
  SESSION_EPOCH_KEY_PREFIX,
  TOKEN_DENYLIST_KEY_PREFIX,
  denylistKeysOf,
} from './revocation-keys';

// Renaming one is a migration, not a refactor: a writer and a reader on different releases would
// stop seeing each other's revocations.
describe('revocation keys', () => {
  it('keeps the names the issuer and every verifier share', () => {
    expect(SESSION_EPOCH_KEY_PREFIX).toBe('auth:epoch:');
    expect(TOKEN_DENYLIST_KEY_PREFIX).toBe('auth:denylist:');
    expect(SESSION_DENYLIST_KEY_PREFIX).toBe('auth:denylist:sid:');
  });

  it('checks the session key only for a token that names a session', () => {
    expect(denylistKeysOf('jti-1')).toEqual(['auth:denylist:jti-1']);
    expect(denylistKeysOf('jti-1', '42')).toEqual(['auth:denylist:jti-1', 'auth:denylist:sid:42']);
  });
});

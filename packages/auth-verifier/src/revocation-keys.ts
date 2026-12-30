// The issuer writes these and every verifier reads them from the same Redis.
export const SESSION_EPOCH_KEY_PREFIX = 'auth:epoch:';
export const TOKEN_DENYLIST_KEY_PREFIX = 'auth:denylist:';
export const SESSION_DENYLIST_KEY_PREFIX = 'auth:denylist:sid:';

/** Every key that revokes this token: checked together, so the session costs no extra round trip. */
export function denylistKeysOf(jti: string, sid?: string): string[] {
  const token = TOKEN_DENYLIST_KEY_PREFIX + jti;
  return sid === undefined ? [token] : [token, SESSION_DENYLIST_KEY_PREFIX + sid];
}

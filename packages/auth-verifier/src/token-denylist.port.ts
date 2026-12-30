/** Revokes otherwise-stateless access tokens: one by its `jti`, or every one of a session by its `sid`. */
export const TOKEN_DENYLIST = Symbol('TOKEN_DENYLIST');

export interface TokenDenylistReader {
  isDenylisted(jti: string, sid?: string): Promise<boolean>;
}

export interface TokenDenylistPort extends TokenDenylistReader {
  /** `expiresAt` is the token's own `exp`; storage must auto-expire the entry. No-op if already past. */
  denylist(jti: string, expiresAt: Date): Promise<void>;

  /** `expiresAt` must outlast every token issued to the session. No-op if already past. */
  denylistSession(sid: string, expiresAt: Date): Promise<void>;
}

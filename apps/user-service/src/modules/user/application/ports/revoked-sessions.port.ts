export const REVOKED_SESSIONS = Symbol('REVOKED_SESSIONS');

/** `position` is `revokedAt` as Postgres text, exact to the microsecond; only ever handed back as a cursor. */
export interface RevokedSession {
  tokenId: string;
  sessionId: string;
  revokedAt: Date;
  position: string;
}

export type RevokedSessionCursor = Pick<RevokedSession, 'tokenId' | 'position'>;

export interface RevokedSessionsPort {
  /** Sessions ended, not merely rotated, in `(position, tokenId)` order: from `since`, or strictly past `after`. */
  listRevoked(since: Date, after: RevokedSessionCursor | null, limit: number): Promise<RevokedSession[]>;
}

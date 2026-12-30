// A refresh that committed just before the revoke signs its token a moment after it.
const SIGNING_MARGIN_MS = 60_000;

/** When the last access token of a session revoked at `revokedAt` has expired by itself. */
export function sessionDenylistExpiry(revokedAt: Date, accessTtlMs: number): Date {
  return new Date(revokedAt.getTime() + accessTtlMs + SIGNING_MARGIN_MS);
}

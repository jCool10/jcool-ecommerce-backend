import type { Role } from '@jcool/platform/rbac';

/** What an access token asserts, whichever key signed it. */
export interface AccessTokenClaims {
  sub: string;
  /** Mirrored from the user at issue time, so it goes stale until the next refresh. */
  role: Role;
  /** The handle a logout denylists. */
  jti: string;
  /** The session it was issued to, denylisted when that session ends; absent from tokens older than the claim. */
  sid?: string;
  /** Rejected once the user's stored epoch moves past it. */
  epoch: number;
}

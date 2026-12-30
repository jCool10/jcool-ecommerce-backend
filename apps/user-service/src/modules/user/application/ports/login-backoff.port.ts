import { HttpException, HttpStatus } from '@nestjs/common';

export const LOGIN_BACKOFF = Symbol('LOGIN_BACKOFF');

export interface LoginAttempt {
  /** Normalized, and not necessarily an account's: an unknown address is counted the same. */
  email: string;
  ip: string;
}

export type LoginAdmission =
  /** `counted` is false from a network the account is known on, and while the counter is unreachable. */
  { allowed: true; counted: boolean } | { allowed: false; retryAfterSec: number };

/**
 * Slows password guessing against one account however many addresses it comes from. It adds to the
 * request throttle and never replaces it, so no method here rejects: an outage lets the login through.
 */
export interface LoginBackoffPort {
  /** Counts the attempt before its password is checked, so parallel guesses cannot all be let in. */
  admit(attempt: LoginAttempt): Promise<LoginAdmission>;

  /** Gives back a counted attempt whose password was never checked. */
  refund(email: string): Promise<void>;

  /** The password was right: forgets the failures and remembers the network. */
  succeeded(attempt: LoginAttempt): Promise<void>;

  /** As `succeeded`, but forgets every other network too: one of them may be why it was replaced. */
  passwordReplaced(attempt: LoginAttempt): Promise<void>;
}

export class LoginTemporarilyBlockedError extends HttpException {
  constructor(readonly retryAfterSec: number) {
    super('Too many failed logins, retry later', HttpStatus.TOO_MANY_REQUESTS);
  }
}

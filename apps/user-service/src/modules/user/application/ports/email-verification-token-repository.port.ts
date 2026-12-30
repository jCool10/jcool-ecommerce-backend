export const EMAIL_VERIFICATION_TOKEN_REPOSITORY = Symbol('EMAIL_VERIFICATION_TOKEN_REPOSITORY');

export interface IssueEmailVerificationTokenInput {
  userId: string;
  /** SHA-256 hex of the opaque token — the raw token is never stored. */
  tokenHash: string;
  expiresAt: Date;
}

export interface EmailVerificationTokenRepositoryPort {
  /**
   * Stores the token and cancels the user's older ones, whole or not at all: a failed issue leaves the
   * previous link live, and of two requests at once exactly the later one's link is.
   */
  issue(input: IssueEmailVerificationTokenInput): Promise<void>;

  /**
   * Spends the token and marks its owner's address verified in one transaction. The owner's id, or
   * null for a token that is not live. A repeat verification keeps the date of the first.
   */
  redeem(tokenHash: string): Promise<string | null>;

  /**
   * Retention sweep: deletes rows expired or already consumed before `cutoff`, at most `limit`,
   * returning how many went. Safe because `redeem` spends a token by a conditional UPDATE guarded by
   * the same two conditions — a row matching this predicate could not have been spent by anyone anyway.
   */
  deleteSpentBefore(cutoff: Date, limit: number): Promise<number>;
}

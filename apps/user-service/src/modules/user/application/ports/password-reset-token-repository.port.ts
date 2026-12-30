export const PASSWORD_RESET_TOKEN_REPOSITORY = Symbol('PASSWORD_RESET_TOKEN_REPOSITORY');

export interface IssuePasswordResetTokenInput {
  userId: string;
  /** SHA-256 hex of the opaque token — the raw token is never stored. */
  tokenHash: string;
  expiresAt: Date;
}

export interface PasswordResetTokenRepositoryPort {
  /**
   * Stores the token, or answers false when the user was given a link minutes ago that still works.
   * Older links stay live: anyone can ask for one, so cancelling them would let a stranger keep the
   * owner from ever using theirs.
   */
  issue(input: IssuePasswordResetTokenInput): Promise<boolean>;

  /** The owner of a live token, else null. An unlocked read: redeeming checks the token again. */
  findRedeemable(tokenHash: string): Promise<string | null>;

  /**
   * Retention sweep: deletes rows expired or already consumed before `cutoff`, at most `limit`,
   * returning how many went. Same safety reasoning as the email-verification twin.
   */
  deleteSpentBefore(cutoff: Date, limit: number): Promise<number>;
}

export const PASSWORD_RESET_TOKEN_REPOSITORY = Symbol('PASSWORD_RESET_TOKEN_REPOSITORY');

export interface CreatePasswordResetTokenInput {
  userId: string;
  /** SHA-256 hex of the opaque token — the raw token is never stored. */
  tokenHash: string;
  expiresAt: Date;
}

export interface PasswordResetTokenRepositoryPort {
  create(input: CreatePasswordResetTokenInput): Promise<void>;

  /** The owner of a live token, else null. An unlocked read: redeeming checks the token again. */
  findRedeemable(tokenHash: string): Promise<string | null>;

  /** Called once a fresh token is stored, so a failed issue leaves the previous one live. */
  invalidateOthersForUser(userId: string, keptTokenHash: string): Promise<void>;

  /**
   * Retention sweep: deletes rows expired or already consumed before `cutoff`, at most `limit`,
   * returning how many went. Same safety reasoning as the email-verification twin.
   */
  deleteSpentBefore(cutoff: Date, limit: number): Promise<number>;
}

import type {
  ConsumeEmailVerificationOutcome,
  CreateEmailVerificationTokenInput,
  EmailVerificationTokenRepositoryPort,
  PasswordResetTokenRepositoryPort,
} from '../application/ports';

/** The two single-use token ports share most of their shape, so one fake serves both. */
export class FakeSingleUseTokenRepository
  implements EmailVerificationTokenRepositoryPort, PasswordResetTokenRepositoryPort
{
  readonly created: CreateEmailVerificationTokenInput[] = [];
  /** Each supersede call, with how many tokens had been created when it ran. */
  readonly superseded: Array<{ userId: string; keptHash: string; afterCreates: number }> = [];
  consumeResult: ConsumeEmailVerificationOutcome = { status: 'invalid' };
  consumedHash?: string;
  redeemableBy: string | null = null;
  lookedUpHash?: string;
  createError?: Error;

  create(input: CreateEmailVerificationTokenInput): Promise<void> {
    if (this.createError) return Promise.reject(this.createError);
    this.created.push(input);
    return Promise.resolve();
  }

  consume(tokenHash: string): Promise<ConsumeEmailVerificationOutcome> {
    this.consumedHash = tokenHash;
    return Promise.resolve(this.consumeResult);
  }

  findRedeemable(tokenHash: string): Promise<string | null> {
    this.lookedUpHash = tokenHash;
    return Promise.resolve(this.redeemableBy);
  }

  invalidateOthersForUser(userId: string, keptHash: string): Promise<void> {
    this.superseded.push({ userId, keptHash, afterCreates: this.created.length });
    return Promise.resolve();
  }

  deleteSpentBefore(): Promise<number> {
    return Promise.resolve(0);
  }
}

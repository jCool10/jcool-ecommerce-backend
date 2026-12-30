import type {
  EmailVerificationTokenRepositoryPort,
  IssuePasswordResetTokenInput,
  PasswordResetTokenRepositoryPort,
} from '../application/ports';

/** What the two single-use token ports share. */
class FakeSingleUseTokenRepository {
  readonly issued: IssuePasswordResetTokenInput[] = [];
  redeemableBy: string | null = null;
  issueError?: Error;

  protected async store(input: IssuePasswordResetTokenInput): Promise<void> {
    if (this.issueError) return Promise.reject(this.issueError);
    this.issued.push(input);
  }

  deleteSpentBefore(): Promise<number> {
    return Promise.resolve(0);
  }
}

export class FakeEmailVerificationTokenRepository
  extends FakeSingleUseTokenRepository
  implements EmailVerificationTokenRepositoryPort
{
  redeemedHash?: string;

  issue(input: IssuePasswordResetTokenInput): Promise<void> {
    return this.store(input);
  }

  redeem(tokenHash: string): Promise<string | null> {
    this.redeemedHash = tokenHash;
    return Promise.resolve(this.redeemableBy);
  }
}

export class FakePasswordResetTokenRepository
  extends FakeSingleUseTokenRepository
  implements PasswordResetTokenRepositoryPort
{
  lookedUpHash?: string;
  recentlyIssued = false;

  async issue(input: IssuePasswordResetTokenInput): Promise<boolean> {
    if (this.recentlyIssued) return false;
    await this.store(input);
    return true;
  }

  findRedeemable(tokenHash: string): Promise<string | null> {
    this.lookedUpHash = tokenHash;
    return Promise.resolve(this.redeemableBy);
  }
}

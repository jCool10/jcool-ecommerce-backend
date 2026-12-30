import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, inArray, isNull, lt, or } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../../../database';
import { IdGeneratorService } from '../application/services/id-generator.service';
import { lockUser } from './lock-user';
import { passwordResetTokens } from './schema/user.schema';
import type { IssuePasswordResetTokenInput, PasswordResetTokenRepositoryPort } from '../application/ports';

const MIN_LINK_INTERVAL_MS = 5 * 60_000;

@Injectable()
export class DrizzlePasswordResetTokenRepository implements PasswordResetTokenRepositoryPort {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly idGeneratorService: IdGeneratorService,
  ) {}

  async issue({ userId, tokenHash, expiresAt }: IssuePasswordResetTokenInput): Promise<boolean> {
    // Minted first: an id comes over the network, and no lock should wait on that.
    const id = await this.idGeneratorService.mintId();
    return this.db.transaction(async (tx) => {
      await lockUser(tx, userId);
      const now = Date.now();
      const [recent] = await tx
        .select({ id: passwordResetTokens.id })
        .from(passwordResetTokens)
        .where(
          and(
            eq(passwordResetTokens.userId, userId),
            isNull(passwordResetTokens.consumedAt),
            gt(passwordResetTokens.expiresAt, new Date(now)),
            gt(passwordResetTokens.createdAt, new Date(now - MIN_LINK_INTERVAL_MS)),
          ),
        )
        .limit(1);
      if (recent) return false;

      await tx.insert(passwordResetTokens).values({ id, userId, tokenHash, expiresAt });
      return true;
    });
  }

  async findRedeemable(tokenHash: string): Promise<string | null> {
    const [row] = await this.db
      .select({ userId: passwordResetTokens.userId })
      .from(passwordResetTokens)
      .where(
        and(
          eq(passwordResetTokens.tokenHash, tokenHash),
          isNull(passwordResetTokens.consumedAt),
          gt(passwordResetTokens.expiresAt, new Date()),
        ),
      )
      .limit(1);
    return row ? row.userId : null;
  }

  async deleteSpentBefore(cutoff: Date, limit: number): Promise<number> {
    // The negation of the redeem guard: a row is collectable exactly when that conditional UPDATE
    // could no longer match it. Postgres has no LIMIT on DELETE, so the batch bound is a subquery.
    const doomed = this.db
      .select({ id: passwordResetTokens.id })
      .from(passwordResetTokens)
      .where(or(lt(passwordResetTokens.expiresAt, cutoff), lt(passwordResetTokens.consumedAt, cutoff)))
      .limit(limit);

    const deleted = await this.db
      .delete(passwordResetTokens)
      .where(inArray(passwordResetTokens.id, doomed))
      .returning({ id: passwordResetTokens.id });
    return deleted.length;
  }
}

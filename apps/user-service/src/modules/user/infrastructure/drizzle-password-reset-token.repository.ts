import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, inArray, isNull, lt, ne, or } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../../../database';
import { IdGeneratorService } from '../application/services/id-generator.service';
import { lockUser } from './lock-user';
import { passwordResetTokens } from './schema/user.schema';
import type { CreatePasswordResetTokenInput, PasswordResetTokenRepositoryPort } from '../application/ports';

@Injectable()
export class DrizzlePasswordResetTokenRepository implements PasswordResetTokenRepositoryPort {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly idGeneratorService: IdGeneratorService,
  ) {}

  async create(input: CreatePasswordResetTokenInput): Promise<void> {
    await this.db.insert(passwordResetTokens).values({
      id: await this.idGeneratorService.mintId(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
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

  async invalidateOthersForUser(userId: string, keptTokenHash: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      // This locks several token rows, as redeeming and changing a password do; without the user
      // lock first, two of them could take those rows in opposite orders and deadlock.
      await lockUser(tx, userId);
      await tx
        .update(passwordResetTokens)
        .set({ consumedAt: new Date() })
        .where(
          and(
            eq(passwordResetTokens.userId, userId),
            isNull(passwordResetTokens.consumedAt),
            ne(passwordResetTokens.tokenHash, keptTokenHash),
          ),
        );
    });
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

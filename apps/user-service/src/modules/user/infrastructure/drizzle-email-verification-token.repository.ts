import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, inArray, isNull, lt, or } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../../../database';
import { IdGeneratorService } from '../application/services/id-generator.service';
import { lockUser } from './lock-user';
import { emailVerificationTokens, users } from './schema/user.schema';
import type { EmailVerificationTokenRepositoryPort, IssueEmailVerificationTokenInput } from '../application/ports';

@Injectable()
export class DrizzleEmailVerificationTokenRepository implements EmailVerificationTokenRepositoryPort {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly idGeneratorService: IdGeneratorService,
  ) {}

  async issue({ userId, tokenHash, expiresAt }: IssueEmailVerificationTokenInput): Promise<void> {
    const id = await this.idGeneratorService.mintId();
    await this.db.transaction(async (tx) => {
      await lockUser(tx, userId);
      await tx
        .update(emailVerificationTokens)
        .set({ consumedAt: new Date() })
        .where(and(eq(emailVerificationTokens.userId, userId), isNull(emailVerificationTokens.consumedAt)));
      await tx.insert(emailVerificationTokens).values({ id, userId, tokenHash, expiresAt });
    });
  }

  async redeem(tokenHash: string): Promise<string | null> {
    const [owner] = await this.db
      .select({ userId: emailVerificationTokens.userId })
      .from(emailVerificationTokens)
      .where(eq(emailVerificationTokens.tokenHash, tokenHash))
      .limit(1);
    if (!owner) return null;

    return this.db.transaction(async (tx) => {
      await lockUser(tx, owner.userId);

      // The WHERE is the guard: only a still-live row is spent, so concurrent submits can't both win.
      const now = new Date();
      const [spent] = await tx
        .update(emailVerificationTokens)
        .set({ consumedAt: now })
        .where(
          and(
            eq(emailVerificationTokens.tokenHash, tokenHash),
            isNull(emailVerificationTokens.consumedAt),
            gt(emailVerificationTokens.expiresAt, now),
          ),
        )
        .returning({ id: emailVerificationTokens.id });
      if (!spent) return null;

      await tx
        .update(users)
        .set({ emailVerifiedAt: now })
        .where(and(eq(users.id, owner.userId), isNull(users.emailVerifiedAt)));
      return owner.userId;
    });
  }

  async deleteSpentBefore(cutoff: Date, limit: number): Promise<number> {
    // The negation of `redeem`'s guard: a row is collectable exactly when that conditional UPDATE
    // could no longer match it. Postgres has no LIMIT on DELETE, so the batch bound is a subquery.
    const doomed = this.db
      .select({ id: emailVerificationTokens.id })
      .from(emailVerificationTokens)
      .where(or(lt(emailVerificationTokens.expiresAt, cutoff), lt(emailVerificationTokens.consumedAt, cutoff)))
      .limit(limit);

    const deleted = await this.db
      .delete(emailVerificationTokens)
      .where(inArray(emailVerificationTokens.id, doomed))
      .returning({ id: emailVerificationTokens.id });
    return deleted.length;
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, inArray, isNull, lt, or, type SQL, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB, type DrizzleTx } from '../../../database';
import { IdGeneratorService } from '../application/services/id-generator.service';
import { lockUser } from './lock-user';
import { passwordResetTokens, refreshTokens, users } from './schema/user.schema';
import type {
  ActiveSession,
  CreateRefreshTokenInput,
  CreateRefreshTokenOutcome,
  PasswordReplacement,
  RedeemPasswordResetInput,
  RefreshTokenOwner,
  RefreshTokenRepositoryPort,
  RotateOutcome,
  RotateRefreshTokenInput,
} from '../application/ports';

@Injectable()
export class DrizzleRefreshTokenRepository implements RefreshTokenRepositoryPort {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly idGeneratorService: IdGeneratorService,
  ) {}

  async create(input: CreateRefreshTokenInput): Promise<CreateRefreshTokenOutcome> {
    const id = await this.idGeneratorService.mintId();
    return this.db.transaction(async (tx) => {
      await lockUser(tx, input.userId);

      const [owner] = await tx
        .select({ passwordHash: users.passwordHash, role: users.role, tokenEpoch: users.tokenEpoch })
        .from(users)
        .where(eq(users.id, input.userId))
        .limit(1);

      // A password replacement holds this lock while it revokes, so a login that verified the old
      // hash either inserts before that revoke runs or sees the new hash here and stores nothing.
      if (!owner || owner.passwordHash !== input.verifiedPasswordHash) {
        return { status: 'credentials_changed' };
      }

      await tx.insert(refreshTokens).values({
        id,
        userId: input.userId,
        tokenHash: input.tokenHash,
        familyId: input.familyId,
        expiresAt: input.expiresAt,
      });
      return { status: 'created', role: owner.role, tokenEpoch: owner.tokenEpoch };
    });
  }

  async findOwner(tokenHash: string): Promise<RefreshTokenOwner | null> {
    const [row] = await this.db
      .select({
        userId: refreshTokens.userId,
        familyId: refreshTokens.familyId,
        revokedAt: refreshTokens.revokedAt,
        replacedByTokenId: refreshTokens.replacedByTokenId,
        expiresAt: refreshTokens.expiresAt,
      })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);
    if (!row) return null;
    return {
      userId: row.userId,
      familyId: row.familyId,
      rotatable: row.revokedAt === null && row.replacedByTokenId === null && row.expiresAt.getTime() > Date.now(),
    };
  }

  /**
   * Rotation and reuse detection share one transaction under the user lock (see {@link lockUser}),
   * so two concurrent refreshes of the same token cannot both insert a successor, and a replayed
   * retired token's family revoke waits out any rotation in flight and catches its successor. A
   * shared lock would let that revoke's statement snapshot predate the successor and miss it.
   */
  async rotate(input: RotateRefreshTokenInput): Promise<RotateOutcome> {
    return this.db.transaction(async (tx) => {
      await lockUser(tx, input.expectedUserId);

      const [record] = await tx
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.tokenHash, input.presentedTokenHash))
        .for('update');

      if (!record || record.userId !== input.expectedUserId) {
        return { status: 'invalid' };
      }

      // A rotation stamps `revokedAt` and `replacedByTokenId` together and nothing rewrites either,
      // so for a replaced row `revokedAt` is the rotation time. A logout or reuse revoke never
      // reaches a replaced row (it only touches rows with no `revokedAt`).
      if (
        record.replacedByTokenId !== null &&
        record.revokedAt !== null &&
        Date.now() - record.revokedAt.getTime() <= input.reuseGraceMs
      ) {
        return { status: 'replayed' };
      }

      // Retired token replayed → can't tell theft from a late replay, so revoke whatever in the
      // family is still live.
      if (record.revokedAt !== null || record.replacedByTokenId !== null) {
        const revokedSiblings = await tx
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshTokens.familyId, record.familyId), isNull(refreshTokens.revokedAt)))
          .returning({ id: refreshTokens.id });
        // Bumped here because only the replay that finds something live ever bumps: were the revoke to
        // commit alone, no later replay would, and the thief's access token would live out its TTL.
        const tokenEpoch = revokedSiblings.length > 0 ? await bumpEpoch(tx, eq(users.id, record.userId)) : null;
        return { status: 'reuse', userId: record.userId, familyId: record.familyId, tokenEpoch };
      }

      if (record.expiresAt.getTime() <= Date.now()) {
        await tx.update(refreshTokens).set({ revokedAt: new Date() }).where(eq(refreshTokens.id, record.id));
        return { status: 'invalid' };
      }

      // Unreachable while retirement and expiry stay one-way; refused rather than trusted.
      if (input.successorId === null) {
        return { status: 'invalid' };
      }

      // Owner's role + epoch in the same tx, so the new token's claims are atomic with the rotation (no TOCTOU).
      const [owner] = await tx
        .select({ role: users.role, tokenEpoch: users.tokenEpoch })
        .from(users)
        .where(eq(users.id, record.userId))
        .limit(1);

      const [successor] = await tx
        .insert(refreshTokens)
        .values({
          id: input.successorId,
          userId: record.userId,
          tokenHash: input.newTokenHash,
          familyId: record.familyId,
          expiresAt: input.newExpiresAt,
        })
        .returning({ id: refreshTokens.id });

      await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date(), replacedByTokenId: successor.id })
        .where(eq(refreshTokens.id, record.id));

      return { status: 'rotated', userId: record.userId, role: owner.role, tokenEpoch: owner.tokenEpoch };
    });
  }

  async revokeAllForUser(userId: string, replacement?: PasswordReplacement): Promise<number | null> {
    return this.db.transaction(async (tx) => {
      // Waits out any rotation or login insert already in flight, so its token gets revoked too.
      await lockUser(tx, userId);

      const epoch = await bumpEpoch(
        tx,
        and(eq(users.id, userId), replacement ? eq(users.passwordHash, replacement.verifiedPasswordHash) : undefined),
        replacement?.newPasswordHash,
      );
      if (epoch === null) return null;

      await revokeLiveRefreshTokens(tx, userId);
      if (replacement) await cancelLiveResetTokens(tx, userId);
      return epoch;
    });
  }

  async redeemPasswordReset(input: RedeemPasswordResetInput): Promise<number | null> {
    return this.db.transaction(async (tx) => {
      await lockUser(tx, input.userId);

      // Read again under the lock: the token may have been spent or cancelled since it was looked up.
      const now = new Date();
      const [redeemed] = await tx
        .update(passwordResetTokens)
        .set({ consumedAt: now })
        .where(
          and(
            eq(passwordResetTokens.tokenHash, input.tokenHash),
            eq(passwordResetTokens.userId, input.userId),
            isNull(passwordResetTokens.consumedAt),
            gt(passwordResetTokens.expiresAt, now),
          ),
        )
        .returning({ id: passwordResetTokens.id });
      if (!redeemed) return null;

      const epoch = await bumpEpoch(tx, eq(users.id, input.userId), input.newPasswordHash);
      await revokeLiveRefreshTokens(tx, input.userId);
      await cancelLiveResetTokens(tx, input.userId);
      return epoch;
    });
  }

  async listActiveSessions(userId: string, currentTokenHash: string | null): Promise<ActiveSession[]> {
    // Rotation leaves exactly one live leaf per family, so non-revoked/unexpired rows = one per session (no grouping).
    const rows = await this.db
      .select({
        familyId: refreshTokens.familyId,
        tokenHash: refreshTokens.tokenHash,
        createdAt: refreshTokens.createdAt,
        expiresAt: refreshTokens.expiresAt,
      })
      .from(refreshTokens)
      .where(
        and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt), gt(refreshTokens.expiresAt, new Date())),
      )
      .orderBy(desc(refreshTokens.createdAt));

    return rows.map((row) => ({
      id: row.familyId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      current: currentTokenHash !== null && row.tokenHash === currentTokenHash,
    }));
  }

  async revokeFamily(userId: string, familyId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // Same reasoning as revokeAllForUser — see there.
      await lockUser(tx, userId);
      // Scoped by userId: a foreign/unknown family affects no rows (→ false → 404) without leaking its existence.
      const revoked = await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(eq(refreshTokens.userId, userId), eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)),
        )
        .returning({ id: refreshTokens.id });
      return revoked.length > 0;
    });
  }

  async deleteCollectable(expiredBefore: Date, revokedBefore: Date, limit: number): Promise<number> {
    // Postgres has no LIMIT on DELETE, so the batch bound is a subquery. `isNull(revokedAt)` on the
    // expiry arm is load-bearing — a rotated token has both timestamps set, and without it that arm
    // would collect one long before its revocation grace runs out.
    const doomed = this.db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(
        or(
          and(lt(refreshTokens.expiresAt, expiredBefore), isNull(refreshTokens.revokedAt)),
          lt(refreshTokens.revokedAt, revokedBefore),
        ),
      )
      .limit(limit);

    const deleted = await this.db
      .delete(refreshTokens)
      .where(inArray(refreshTokens.id, doomed))
      .returning({ id: refreshTokens.id });
    return deleted.length;
  }
}

/** Rejects every access token minted so far. Null when `guard` matches no user. */
async function bumpEpoch(tx: DrizzleTx, guard: SQL | undefined, newPasswordHash?: string): Promise<number | null> {
  const [user] = await tx
    .update(users)
    .set({
      tokenEpoch: sql`${users.tokenEpoch} + 1`,
      ...(newPasswordHash !== undefined && { passwordHash: newPasswordHash }),
    })
    .where(guard)
    .returning({ tokenEpoch: users.tokenEpoch });
  return user?.tokenEpoch ?? null;
}

async function revokeLiveRefreshTokens(tx: DrizzleTx, userId: string): Promise<void> {
  await tx
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
}

async function cancelLiveResetTokens(tx: DrizzleTx, userId: string): Promise<void> {
  const now = new Date();
  await tx
    .update(passwordResetTokens)
    .set({ consumedAt: now })
    .where(
      and(
        eq(passwordResetTokens.userId, userId),
        isNull(passwordResetTokens.consumedAt),
        gt(passwordResetTokens.expiresAt, now),
      ),
    );
}

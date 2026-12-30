import { Inject, Injectable } from '@nestjs/common';
import { and, asc, gte, isNull, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../../../database';
import type { RevokedSession, RevokedSessionCursor, RevokedSessionsPort } from '../application/ports';
import { refreshTokens } from './schema/user.schema';

@Injectable()
export class DrizzleRevokedSessionsRepository implements RevokedSessionsPort {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  // The cursor stays text for the reason in DrizzleSessionEpochRepository.
  async listRevoked(since: Date, after: RevokedSessionCursor | null, limit: number): Promise<RevokedSession[]> {
    const { id, familyId, revokedAt, replacedByTokenId } = refreshTokens;
    const rows = await this.db
      .select({ tokenId: id, sessionId: familyId, revokedAt, position: sql<string>`${revokedAt}::text` })
      .from(refreshTokens)
      .where(
        and(
          // A rotation stamps `revoked_at` too, along with the successor; its session goes on.
          isNull(replacedByTokenId),
          after
            ? and(
                gte(revokedAt, sql`${after.position}::timestamptz`),
                sql`(${revokedAt}, ${id}) > (${after.position}::timestamptz, ${after.tokenId}::bigint)`,
              )
            : gte(revokedAt, since),
        ),
      )
      .orderBy(asc(revokedAt), asc(id))
      .limit(limit);
    return rows.map((row) => ({ ...row, revokedAt: row.revokedAt as Date }));
  }
}

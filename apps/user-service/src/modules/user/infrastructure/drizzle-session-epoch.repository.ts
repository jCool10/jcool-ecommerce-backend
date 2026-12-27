import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gte, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../../../database';
import { users } from './schema/user.schema';
import type { EpochChange, EpochChangeCursor, SessionEpochChangesPort, SessionEpochReader } from '../application/ports';

/** Read-only: every bump commits with the refresh-token revoke it belongs to, in that repository. */
@Injectable()
export class DrizzleSessionEpochRepository implements SessionEpochReader, SessionEpochChangesPort {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async current(userId: string): Promise<number | null> {
    const [row] = await this.db
      .select({ tokenEpoch: users.tokenEpoch })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row ? row.tokenEpoch : null;
  }

  // The cursor stays text: `updated_at` holds microseconds, a Date keeps milliseconds, and a
  // truncated cursor would hand back the rows it was meant to step past.
  listChanges(since: Date, after: EpochChangeCursor | null, limit: number): Promise<EpochChange[]> {
    return this.db
      .select({ userId: users.id, epoch: users.tokenEpoch, updatedAt: sql<string>`${users.updatedAt}::text` })
      .from(users)
      .where(
        after
          ? and(
              gte(users.updatedAt, sql`${after.updatedAt}::timestamptz`),
              sql`(${users.updatedAt}, ${users.id}) > (${after.updatedAt}::timestamptz, ${after.userId}::bigint)`,
            )
          : gte(users.updatedAt, since),
      )
      .orderBy(asc(users.updatedAt), asc(users.id))
      .limit(limit);
  }
}

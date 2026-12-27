import { sql } from 'drizzle-orm';
import type { DrizzleTx } from '../../../database';

/**
 * Transaction-scoped exclusive advisory lock on the user id: one session or credential write per
 * user at a time. Always taken before any row lock, so lock order stays acyclic.
 */
export async function lockUser(tx: DrizzleTx, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${userId}::bigint)`);
}

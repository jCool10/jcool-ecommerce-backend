import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { SESSION_EPOCH_KEY_PREFIX } from '@jcool/auth-verifier';
import type { DrizzleDB } from '../../src/database';
import {
  REVOKED_SESSIONS,
  type RevokedSessionsPort,
} from '../../src/modules/user/application/ports/revoked-sessions.port';
import {
  SESSION_EPOCH_CHANGES,
  type SessionEpochChangesPort,
} from '../../src/modules/user/application/ports/session-epoch-changes.port';
import { SessionEpochReconciler } from '../../src/modules/user/application/services/session-epoch-reconciler';
import { refreshTokens, users } from '../../src/modules/user/infrastructure/schema/user.schema';
import { closeAppAfterAll, createTestAppWithPool, redisOf, resetDatabaseBeforeEach } from '../setup/harness';
import { publishedEpoch } from '../setup/session-epoch.helper';
import { inProcessIdGenerator } from '../setup/test-app.factory';

// SessionEpochReconciler's page size.
const PAGE_SIZE = 500;

describe('Session epoch reconcile paging (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  async function seedUsers(count: number, updatedAt: Date): Promise<string[]> {
    const rows = [];
    for (let i = 0; i < count; i++) {
      const [id] = await inProcessIdGenerator.mint();
      rows.push({ id, email: `paging-${i}@test.local`, passwordHash: 'not-a-real-hash', updatedAt });
    }
    await db.insert(users).values(rows);
    return rows.map((row) => row.id);
  }

  it('republishes a bump Redis never saw when it sorts onto the second page', async () => {
    const stamp = new Date();
    // One shared timestamp across the page boundary, so page two is found by the id half of the cursor.
    const ids = await seedUsers(PAGE_SIZE + 2, stamp);
    const [lost] = ids;
    await pool.query(`UPDATE users SET token_epoch = token_epoch + 1, updated_at = $2 WHERE id = $1`, [
      lost,
      new Date(stamp.getTime() + 1),
    ]);
    const listChanges = vi.spyOn(app.get<SessionEpochChangesPort>(SESSION_EPOCH_CHANGES), 'listChanges');

    await app.get(SessionEpochReconciler).reconcileOnce();

    expect(listChanges).toHaveBeenCalledTimes(2);
    expect(await publishedEpoch(app, lost)).toBe(1);
    const published = await redisOf(app).mget(ids.map((id) => SESSION_EPOCH_KEY_PREFIX + id));
    expect(published.filter((epoch) => epoch === null)).toEqual([]);
    listChanges.mockRestore();
  });

  it('reads every session revoked at one instant, page by page, and none that only rotated', async () => {
    const at = new Date();
    const [owner] = await seedUsers(1, at);
    const ids = await inProcessIdGenerator.mint(5);
    const rotated = ids[2];
    await db.insert(refreshTokens).values(
      ids.map((id) => ({
        id,
        userId: owner,
        familyId: id,
        tokenHash: `paging-${id}`,
        expiresAt: new Date(at.getTime() + 3_600_000),
        revokedAt: at,
        replacedByTokenId: id === rotated ? ids[4] : null,
      })),
    );
    const revoked = app.get<RevokedSessionsPort>(REVOKED_SESSIONS);
    const since = new Date(at.getTime() - 1000);

    const first = await revoked.listRevoked(since, null, 3);
    const second = await revoked.listRevoked(since, first[2], 3);

    expect(first).toHaveLength(3);
    expect([...first, ...second].map(({ tokenId }) => tokenId)).toEqual(ids.filter((id) => id !== rotated));
  });
});

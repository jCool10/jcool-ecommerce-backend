import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AUTH_AUDIT, type AuthAuditPort } from '../../src/modules/user/application/ports/auth-audit.port';
import {
  SESSION_EPOCH_PUBLISHER,
  type SessionEpochPublisherPort,
} from '../../src/modules/user/application/ports/session-epoch-publisher.port';
import { SessionEpochReconciler } from '../../src/modules/user/application/services/session-epoch-reconciler';
import { ageRotation, authHeader, loginAs, sessionFrom, sessionHeaders, type Session } from '../setup/auth.helper';
import { whileUserUpdatesFail } from '../setup/failing-user-update.helper';
import { createTestUser } from '../setup/fixtures/user.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';
import { publishedEpoch, storedEpoch } from '../setup/session-epoch.helper';

// The harness leaves REFRESH_REUSE_GRACE at its 20 s default.
const PAST_GRACE_MS = 60_000;

describe('Refresh-token reuse revokes the family and bumps the epoch together (integration)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const refresh = (session: Session): Promise<request.Response> =>
    request(app.getHttpServer())
      .post('/auth/refresh')
      .set(sessionHeaders(session))
      .then((res) => res);

  const me = (session: Session): Promise<number> =>
    request(app.getHttpServer())
      .get('/auth/me')
      .set(authHeader(session.accessToken))
      .then((res) => res.status);

  /** A session rotated once, long enough ago that presenting `retired` again is reuse. */
  async function stolenSession(): Promise<{ userId: string; retired: Session; live: Session }> {
    const { user, password } = await createTestUser(app);
    const retired = await loginAs(app, { email: user.email, password });
    const live = sessionFrom(await refresh(retired));
    await ageRotation(pool, retired, PAST_GRACE_MS);
    return { userId: user.id, retired, live };
  }

  // A revoke that committed alone would never bump later: the next replay finds nothing live.
  it('a replay whose bump fails revokes nothing, so the next replay still answers the theft', async () => {
    const { userId, retired, live } = await stolenSession();

    const failed = await whileUserUpdatesFail(pool, 'token_epoch', () => refresh(retired));
    expect(failed.status).toBe(500);

    expect((await refresh(retired)).status).toBe(401);
    expect(await storedEpoch(pool, userId)).toBe(1);
    expect(await me(live)).toBe(401);
    expect((await refresh(live)).status).toBe(401);
  });

  it('keeps the bump and the audit trail when Redis is down, and the reconciler publishes it', async () => {
    const { userId, retired, live } = await stolenSession();
    const record = vi.spyOn(app.get<AuthAuditPort>(AUTH_AUDIT, { strict: false }), 'record');
    const publish = vi
      .spyOn(app.get<SessionEpochPublisherPort>(SESSION_EPOCH_PUBLISHER), 'publish')
      .mockRejectedValue(new Error('Connection is closed.'));

    expect((await refresh(retired)).status).toBe(500);

    expect(await storedEpoch(pool, userId)).toBe(1);
    expect(await publishedEpoch(app, userId)).toBeNull();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ event: 'token.reuse_detected', userId }));

    publish.mockRestore();
    await app.get(SessionEpochReconciler).reconcileOnce();

    expect(await publishedEpoch(app, userId)).toBe(1);
    expect(await me(live)).toBe(401);
  });

  it('a second replay against the revoked family does not bump again', async () => {
    const { userId, retired } = await stolenSession();

    expect((await refresh(retired)).status).toBe(401);
    expect((await refresh(retired)).status).toBe(401);

    expect(await storedEpoch(pool, userId)).toBe(1);
  });
});

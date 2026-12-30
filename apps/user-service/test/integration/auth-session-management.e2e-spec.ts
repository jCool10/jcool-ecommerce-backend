import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { encode } from '@jcool/id-codec';
import { hashRefreshToken } from '../../src/modules/user/application/hash-refresh-token';
import { SessionEpochReconciler } from '../../src/modules/user/application/services/session-epoch-reconciler';
import { SessionService } from '../../src/modules/user/application/services/session.service';
import { type Session, authHeader, loginAs, sessionFrom, sessionHeaders } from '../setup/auth.helper';
import { createTestUser } from '../setup/fixtures/user.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';
import { withRedisDown } from '../setup/redis-outage';

// The epoch bump behind logout-all and change-password rejects every outstanding access token at once.
describe('Auth session management (integration, real Postgres + Redis)', () => {
  let app: INestApplication;
  let pool: Pool;

  const password = 'Password123!';
  const newPassword = 'NewPassword456!';

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  const me = async (accessToken: string): Promise<number> =>
    (await request(app.getHttpServer()).get('/auth/me').set(authHeader(accessToken))).status;

  const familyOf = async ({ refreshToken }: Session): Promise<string> => {
    const { rows } = await pool.query<{ family_id: string }>(
      'SELECT family_id::text FROM refresh_tokens WHERE token_hash = $1',
      [hashRefreshToken(refreshToken)],
    );
    return rows[0].family_id;
  };

  const revoke = (id: string, by: Session) =>
    request(app.getHttpServer()).delete(`/auth/sessions/${id}`).set(authHeader(by.accessToken));

  it('refuses every session route without a bearer token with 401', async () => {
    const server = app.getHttpServer();

    const statuses = [
      (await request(server).post('/auth/change-password').send({ currentPassword: password, newPassword })).status,
      (await request(server).get('/auth/sessions')).status,
      (await request(server).post('/auth/logout-all')).status,
    ];

    expect(statuses).toEqual([401, 401, 401]);
  });

  describe('POST /auth/change-password', () => {
    it('swaps the credential: the new password logs in, the old one no longer does', async () => {
      const { user } = await createTestUser(app, { password });
      const session = await loginAs(app, { email: user.email, password });

      await request(app.getHttpServer())
        .post('/auth/change-password')
        .set(authHeader(session.accessToken))
        .send({ currentPassword: password, newPassword })
        .expect(204);

      await request(app.getHttpServer()).post('/auth/login').send({ email: user.email, password }).expect(401);
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: user.email, password: newPassword })
        .expect(200);
    });

    it("revokes every session, the caller's access token and refresh cookie included", async () => {
      const { user } = await createTestUser(app, { password });
      const session = await loginAs(app, { email: user.email, password });

      await request(app.getHttpServer()).get('/auth/me').set(authHeader(session.accessToken)).expect(200);

      await request(app.getHttpServer())
        .post('/auth/change-password')
        .set(authHeader(session.accessToken))
        .send({ currentPassword: password, newPassword })
        .expect(204);

      await request(app.getHttpServer()).get('/auth/me').set(authHeader(session.accessToken)).expect(401);
      await request(app.getHttpServer()).post('/auth/refresh').set(sessionHeaders(session)).expect(401);
    });

    it('rejects a wrong current password (401) and leaves the credential unchanged', async () => {
      const { user } = await createTestUser(app, { password });
      const session = await loginAs(app, { email: user.email, password });

      await request(app.getHttpServer())
        .post('/auth/change-password')
        .set(authHeader(session.accessToken))
        .send({ currentPassword: 'not-my-password', newPassword })
        .expect(401);

      await request(app.getHttpServer()).post('/auth/login').send({ email: user.email, password }).expect(200);
    });

    it('rejects a too-short new password with 400', async () => {
      const { user } = await createTestUser(app, { password });
      const session = await loginAs(app, { email: user.email, password });

      await request(app.getHttpServer())
        .post('/auth/change-password')
        .set(authHeader(session.accessToken))
        .send({ currentPassword: password, newPassword: 'short' })
        .expect(400);
    });
  });

  describe('GET /auth/sessions + DELETE /auth/sessions/:id', () => {
    it("lists a user's active sessions and flags the one making the request", async () => {
      const { user } = await createTestUser(app, { password });
      const a = await loginAs(app, { email: user.email, password });
      await loginAs(app, { email: user.email, password });

      const res = await request(app.getHttpServer())
        .get('/auth/sessions')
        .set(authHeader(a.accessToken))
        .set(sessionHeaders(a))
        .expect(200);

      expect(res.body).toHaveLength(2);
      expect(res.body.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
      for (const s of res.body) {
        expect(s).toMatchObject({
          id: expect.any(String),
          createdAt: expect.any(String),
          expiresAt: expect.any(String),
          current: expect.any(Boolean),
        });
      }
    });

    it("revokes one remote session and leaves the caller's own able to rotate", async () => {
      const { user } = await createTestUser(app, { password });
      const a = await loginAs(app, { email: user.email, password });
      const b = await loginAs(app, { email: user.email, password });

      const list = await request(app.getHttpServer())
        .get('/auth/sessions')
        .set(authHeader(a.accessToken))
        .set(sessionHeaders(a))
        .expect(200);
      const other = list.body.find((s: { current: boolean }) => !s.current) as { id: string };

      await request(app.getHttpServer())
        .delete(`/auth/sessions/${other.id}`)
        .set(authHeader(a.accessToken))
        .expect(204);

      await request(app.getHttpServer()).post('/auth/refresh').set(sessionHeaders(b)).expect(401);
      await request(app.getHttpServer()).post('/auth/refresh').set(sessionHeaders(a)).expect(200);
    });

    it("refuses the revoked session's access tokens at the next request, and no other session's", async () => {
      const { user } = await createTestUser(app, { password });
      const kept = await loginAs(app, { email: user.email, password });
      const ended = await loginAs(app, { email: user.email, password });
      const rotated = sessionFrom(
        await request(app.getHttpServer()).post('/auth/refresh').set(sessionHeaders(ended)).expect(200),
      );
      for (const { accessToken } of [kept, ended, rotated]) expect(await me(accessToken)).toBe(200);

      await revoke(await familyOf(ended), kept).expect(204);

      expect(await me(ended.accessToken)).toBe(401);
      expect(await me(rotated.accessToken)).toBe(401);
      expect(await me(kept.accessToken)).toBe(200);
    });

    // A rotation stamps the old token revoked as well, and every active user rotates.
    it('leaves a session alone when all it did was refresh', async () => {
      const { user } = await createTestUser(app, { password });
      const session = await loginAs(app, { email: user.email, password });
      const rotated = sessionFrom(
        await request(app.getHttpServer()).post('/auth/refresh').set(sessionHeaders(session)).expect(200),
      );

      await app.get(SessionEpochReconciler).reconcileOnce();

      expect(await me(rotated.accessToken)).toBe(200);
      expect(await me(session.accessToken)).toBe(200);
    });

    // The revoke commits before Redis is written, and a retry finds no live session left to revoke.
    it('refuses them after the next reconcile pass when Redis was down at the revoke', async () => {
      const { user } = await createTestUser(app, { password });
      const kept = await loginAs(app, { email: user.email, password });
      const ended = await loginAs(app, { email: user.email, password });
      const id = await familyOf(ended);
      const service = app.get(SessionService);

      // Straight to the service: with Redis down the verifier would refuse the caller first.
      await withRedisDown(app, async () => {
        await expect(service.revokeSession(user.id, id)).rejects.toThrow();
      });
      await revoke(id, kept).expect(404);
      expect(await me(ended.accessToken)).toBe(200);

      await app.get(SessionEpochReconciler).reconcileOnce();

      expect(await me(ended.accessToken)).toBe(401);
      expect(await me(kept.accessToken)).toBe(200);
    });

    it('404s revoking a session that belongs to another user', async () => {
      const owner = await createTestUser(app, { password });
      const ownerSession = await loginAs(app, { email: owner.user.email, password });
      const ownerList = await request(app.getHttpServer())
        .get('/auth/sessions')
        .set(authHeader(ownerSession.accessToken))
        .expect(200);
      const foreignId = (ownerList.body[0] as { id: string }).id;

      const attacker = await createTestUser(app, { password });
      const attackerSession = await loginAs(app, { email: attacker.user.email, password });

      await request(app.getHttpServer())
        .delete(`/auth/sessions/${foreignId}`)
        .set(authHeader(attackerSession.accessToken))
        .expect(404);

      await request(app.getHttpServer()).post('/auth/refresh').set(sessionHeaders(ownerSession)).expect(200);
    });

    it('404s an unknown session id and 400s a malformed one', async () => {
      const { user } = await createTestUser(app, { password });
      const a = await loginAs(app, { email: user.email, password });

      const unknown = encode({ tsMs: Date.now(), nodeId: 1, sequence: 0 });

      await request(app.getHttpServer()).delete(`/auth/sessions/${unknown}`).set(authHeader(a.accessToken)).expect(404);
      for (const malformed of ['not-an-id', randomUUID()]) {
        await request(app.getHttpServer())
          .delete(`/auth/sessions/${malformed}`)
          .set(authHeader(a.accessToken))
          .expect(400);
      }
    });
  });

  describe('POST /auth/logout-all (session epoch)', () => {
    it('kills every access token and refresh cookie of the user at once', async () => {
      const { user } = await createTestUser(app, { password });
      const a = await loginAs(app, { email: user.email, password });
      const b = await loginAs(app, { email: user.email, password });

      await request(app.getHttpServer()).get('/auth/me').set(authHeader(a.accessToken)).expect(200);
      await request(app.getHttpServer()).get('/auth/me').set(authHeader(b.accessToken)).expect(200);

      await request(app.getHttpServer()).post('/auth/logout-all').set(authHeader(a.accessToken)).expect(204);

      await request(app.getHttpServer()).get('/auth/me').set(authHeader(a.accessToken)).expect(401);
      await request(app.getHttpServer()).get('/auth/me').set(authHeader(b.accessToken)).expect(401);
      await request(app.getHttpServer()).post('/auth/refresh').set(sessionHeaders(a)).expect(401);
      await request(app.getHttpServer()).post('/auth/refresh').set(sessionHeaders(b)).expect(401);
    });

    it('lets the user log in again afterward under the new epoch', async () => {
      const { user } = await createTestUser(app, { password });
      const a = await loginAs(app, { email: user.email, password });

      await request(app.getHttpServer()).post('/auth/logout-all').set(authHeader(a.accessToken)).expect(204);

      const fresh = await loginAs(app, { email: user.email, password });
      await request(app.getHttpServer()).get('/auth/me').set(authHeader(fresh.accessToken)).expect(200);
    });
  });
});

import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { reservationRoutes, stockGateRoutes, stockRoutes } from '@jcool/internal-contracts';
import { MINTED_ID, NOT_ENTITY_IDS, NUMERIC_ID_COLUMNS, testId } from '@jcool/testing/entity-ids';
import { authHeader } from '../setup/bearer.helper';
import { E2E_API_CALLER_TOKEN } from '../setup/e2e-env';
import { createTestAdminPrincipal } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, internalPost, resetDatabaseBeforeEach } from '../setup/harness';

const holdUntil = () => new Date(Date.now() + 3_600_000).toISOString();

describe('Row ids (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  const expectMintedIds = async (sql: string): Promise<void> => {
    const { rows } = await pool.query<{ id: string }>(sql);
    expect(rows.length).toBeGreaterThan(0);
    for (const { id } of rows) expect(id).toMatch(MINTED_ID);
  };

  it('keeps every id in a uuid column', async () => {
    expect((await pool.query(NUMERIC_ID_COLUMNS)).rows).toEqual([]);
  });

  it('mints stock level and reservation ids', async () => {
    const { accessToken } = await createTestAdminPrincipal(app);
    const variantId = testId();

    await request(app.getHttpServer())
      .put(`/admin/inventory/${variantId}`)
      .set(authHeader(accessToken))
      .send({ quantityOnHand: 3 })
      .expect(200);
    await internalPost(app, reservationRoutes.try(testId()))
      .send({ lines: [{ variantId, quantity: 1 }], holdUntil: holdUntil() })
      .expect(201);

    await expectMintedIds('SELECT id FROM stock_levels');
    await expectMintedIds('SELECT id FROM reservations');
  });

  it.each(NOT_ENTITY_IDS)('400s %j wherever an id belongs', async (notAnId) => {
    const { accessToken } = await createTestAdminPrincipal(app);
    const segment = encodeURIComponent(notAnId);
    const level = `/admin/inventory/${segment}`;
    const admin = request(app.getHttpServer());
    const auth = authHeader(accessToken);
    const line = { variantId: testId(), quantity: 1 };
    const admission = { orderId: testId(), userId: testId(), lines: [line], userLimit: 1, holdMs: 60_000 };

    const answers = [
      await admin.get(level).set(auth),
      await admin.put(level).set(auth).send({ quantityOnHand: 1 }),
      await admin.post(`${level}/adjust`).set(auth).send({ delta: 1 }),
      await internalPost(app, reservationRoutes.try(notAnId)).send({ lines: [line], holdUntil: holdUntil() }),
      await internalPost(app, reservationRoutes.command(notAnId, 'commit')),
      await internalPost(app, reservationRoutes.command(notAnId, 'release')),
      await internalPost(app, reservationRoutes.command(notAnId, 'restock')),
      await internalPost(app, reservationRoutes.status).send({ orderIds: [notAnId] }),
      await internalPost(app, reservationRoutes.try(testId())).send({
        lines: [{ variantId: notAnId, quantity: 1 }],
        holdUntil: holdUntil(),
      }),
      await internalPost(app, stockRoutes.availability, E2E_API_CALLER_TOKEN).send({ variantIds: [notAnId] }),
      await internalPost(app, stockGateRoutes.admit).send({ ...admission, orderId: notAnId }),
      await internalPost(app, stockGateRoutes.admit).send({ ...admission, userId: notAnId }),
      await internalPost(app, stockGateRoutes.admit).send({ ...admission, lines: [{ ...line, variantId: notAnId }] }),
      await internalPost(app, stockGateRoutes.cancel).send({ orderId: notAnId }),
    ];

    expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 400));
    // A body or header refused for another reason would be a 400 too.
    for (const { text } of answers) expect(text).toMatch(/id is expected|must be an id/);
  });
});

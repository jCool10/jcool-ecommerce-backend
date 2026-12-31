import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reservationRoutes } from '@jcool/internal-contracts';
import { MAX_STOCK_ON_HAND } from '../../src/modules/inventory/domain/stock-limits';
import { authHeader } from '../setup/bearer.helper';
import { readStock, seedStock } from '../setup/fixtures/inventory.fixture';
import { createTestAdminPrincipal } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, internalPost } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';
import { resetDatabase } from '../setup/reset-database';

const ABSENT_ID = testId();

// The check constraints decide what a level may become; the endpoint reports a violation as 409.
describe('Admin inventory (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let adminToken: string;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);

  beforeEach(async () => {
    await resetDatabase(pool);
    adminToken = (await createTestAdminPrincipal(app)).accessToken;
  });

  const server = () => app.getHttpServer();

  const setStock = (variantId: string, quantityOnHand: number): request.Test =>
    request(server()).put(`/admin/inventory/${variantId}`).set(authHeader(adminToken)).send({ quantityOnHand });

  const replaceStock = (variantId: string, body: { quantityOnHand: number; expectedOnHand: unknown }): request.Test =>
    request(server()).put(`/admin/inventory/${variantId}`).set(authHeader(adminToken)).send(body);

  const adjustStock = (variantId: string, delta: number): request.Test =>
    request(server()).post(`/admin/inventory/${variantId}/adjust`).set(authHeader(adminToken)).send({ delta });

  const getStock = (variantId: string): request.Test =>
    request(server()).get(`/admin/inventory/${variantId}`).set(authHeader(adminToken));

  // A checkout's hold, placed the way the saga places it.
  async function skuWithHold(onHand: number, quantity: number): Promise<string> {
    const variantId = testId();
    await seedStock(app, variantId, onHand);
    await internalPost(app, reservationRoutes.try(testId()))
      .send({ lines: [{ variantId, quantity }], holdUntil: new Date(Date.now() + 3_600_000).toISOString() })
      .expect(201);
    return variantId;
  }

  describe('PUT /admin/inventory/:variantId', () => {
    it('creates a valid stock row for a SKU that has never had one', async () => {
      const variantId = testId();

      const res = await setStock(variantId, 40).expect(200);

      expect(res.body).toEqual({ variantId, quantityOnHand: 40, quantityReserved: 0, available: 40 });
      expect(await readStock(app, variantId)).toMatchObject({ quantityOnHand: 40, quantityReserved: 0 });
    });

    it('restates an existing level and leaves its reservations alone', async () => {
      const variantId = await skuWithHold(10, 4);

      const res = await setStock(variantId, 25).expect(200);

      expect(res.body).toEqual({ variantId, quantityOnHand: 25, quantityReserved: 4, available: 21 });
    });

    it('refuses a level below what is already reserved', async () => {
      const variantId = await skuWithHold(10, 4);

      await setStock(variantId, 3).expect(409);

      expect(await readStock(app, variantId)).toMatchObject({ quantityOnHand: 10, quantityReserved: 4 });
    });

    it('leaves a level alone when a sale moved it after the admin read it', async () => {
      const variantId = testId();
      const orderId = testId();
      await seedStock(app, variantId, 10);
      await internalPost(app, reservationRoutes.try(orderId))
        .send({ lines: [{ variantId, quantity: 4 }], holdUntil: new Date(Date.now() + 3_600_000).toISOString() })
        .expect(201);
      const { quantityOnHand: seen } = (await getStock(variantId).expect(200)).body as { quantityOnHand: number };
      await internalPost(app, reservationRoutes.command(orderId, 'commit')).expect(200);

      await replaceStock(variantId, { quantityOnHand: seen + 5, expectedOnHand: seen }).expect(409);
      expect(await readStock(app, variantId)).toMatchObject({ quantityOnHand: 6, quantityReserved: 0 });

      await replaceStock(variantId, { quantityOnHand: 11, expectedOnHand: 6 }).expect(200);
      expect(await readStock(app, variantId)).toMatchObject({ quantityOnHand: 11 });
    });

    it('creates no level for a SKU expected to have one', async () => {
      const variantId = testId();

      await replaceStock(variantId, { quantityOnHand: 5, expectedOnHand: 0 }).expect(409);

      expect(await readStock(app, variantId)).toBeUndefined();
    });

    it('rejects an expected level that is null or not a whole number with 400', async () => {
      const variantId = testId();
      await seedStock(app, variantId, 5);

      for (const expectedOnHand of [null, -1, 1.5, 2 ** 31]) {
        await replaceStock(variantId, { quantityOnHand: 9, expectedOnHand }).expect(400);
      }
      expect(await readStock(app, variantId)).toMatchObject({ quantityOnHand: 5 });
    });

    it('rejects a negative, fractional or over-specified level with 400', async () => {
      const variantId = testId();
      await seedStock(app, variantId, 5);

      await setStock(variantId, -1).expect(400);
      await request(server())
        .put(`/admin/inventory/${variantId}`)
        .set(authHeader(adminToken))
        .send({ quantityOnHand: 1.5 })
        .expect(400);
      await request(server())
        .put(`/admin/inventory/${variantId}`)
        .set(authHeader(adminToken))
        .send({ quantityOnHand: 5, quantityReserved: 99 })
        .expect(400);
    });

    it('accepts the ceiling and rejects anything past it with 400, never reaching the column', async () => {
      const variantId = testId();

      await setStock(variantId, MAX_STOCK_ON_HAND).expect(200);
      await setStock(variantId, MAX_STOCK_ON_HAND + 1).expect(400);
      await setStock(variantId, 2 ** 31).expect(400);

      expect(await readStock(app, variantId)).toMatchObject({ quantityOnHand: MAX_STOCK_ON_HAND });
    });
  });

  describe('POST /admin/inventory/:variantId/adjust', () => {
    it('moves the level by a delta and returns the new level', async () => {
      const variantId = await skuWithHold(10, 4);

      expect((await adjustStock(variantId, 15).expect(200)).body).toEqual({
        variantId,
        quantityOnHand: 25,
        quantityReserved: 4,
        available: 21,
      });
      expect((await adjustStock(variantId, -5).expect(200)).body).toMatchObject({ quantityOnHand: 20 });
    });

    it('refuses to adjust a SKU whose stock was never initialised', async () => {
      const variantId = testId();

      await adjustStock(variantId, 25).expect(404);

      expect(await readStock(app, variantId)).toBeUndefined();
    });

    it('refuses an adjustment that would oversell or go below zero', async () => {
      const variantId = await skuWithHold(10, 4);

      await adjustStock(variantId, -7).expect(409);
      await adjustStock(variantId, -20).expect(409);

      expect(await readStock(app, variantId)).toMatchObject({ quantityOnHand: 10, quantityReserved: 4 });
    });

    it('refuses an adjustment past the ceiling with 409 and leaves the level alone', async () => {
      const variantId = testId();
      await seedStock(app, variantId, MAX_STOCK_ON_HAND - 5);

      await adjustStock(variantId, 6).expect(409);
      await adjustStock(variantId, 5).expect(200);

      expect(await readStock(app, variantId)).toMatchObject({ quantityOnHand: MAX_STOCK_ON_HAND });
    });

    it('rejects a delta outside the ceiling in either direction with 400', async () => {
      const variantId = testId();
      await seedStock(app, variantId, 5);

      await adjustStock(variantId, MAX_STOCK_ON_HAND + 1).expect(400);
      await adjustStock(variantId, -MAX_STOCK_ON_HAND - 1).expect(400);
      await adjustStock(variantId, 2 ** 31).expect(400);
    });

    it('rejects a zero delta with 400', async () => {
      const variantId = testId();
      await seedStock(app, variantId, 5);

      await adjustStock(variantId, 0).expect(400);
    });
  });

  describe('GET /admin/inventory/:variantId', () => {
    it('reads a level back with available derived from it', async () => {
      const variantId = await skuWithHold(10, 4);

      expect((await getStock(variantId).expect(200)).body).toEqual({
        variantId,
        quantityOnHand: 10,
        quantityReserved: 4,
        available: 6,
      });
    });

    it('answers 404 for a SKU with no stock row, and 400 for a malformed id', async () => {
      await getStock(ABSENT_ID).expect(404);
      await request(server()).get('/admin/inventory/not-an-id').set(authHeader(adminToken)).expect(400);
    });
  });
});

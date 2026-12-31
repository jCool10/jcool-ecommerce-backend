import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { MINTED_ID, NOT_ENTITY_IDS, NUMERIC_ID_COLUMNS, testId } from '@jcool/testing/entity-ids';
import { authHeader } from '../setup/bearer.helper';
import { addToCart, checkout, seedSellableSku } from '../setup/fixtures/order-flow.fixture';
import { createTestAdminPrincipal, createTestPrincipal } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';

describe('Row ids (integration, real Postgres + Redis)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  const expectMintedIds = async (sql: string, params: unknown[] = []): Promise<void> => {
    const { rows } = await pool.query<{ id: string }>(sql, params);
    expect(rows.length).toBeGreaterThan(0);
    for (const { id } of rows) expect(id).toMatch(MINTED_ID);
  };

  const placeOrder = async (): Promise<{ accessToken: string; orderId: string }> => {
    const sku = await seedSellableSku(app, { onHand: 5 });
    const { accessToken } = await createTestPrincipal(app);
    await addToCart(app, accessToken, sku.variantId, 2);
    const order = await checkout(app, accessToken).expect(201);
    return { accessToken, orderId: order.body.id as string };
  };

  it('keeps every id in a uuid column', async () => {
    expect((await pool.query(NUMERIC_ID_COLUMNS)).rows).toEqual([]);
  });

  it('mints the order and everything under it', async () => {
    const { orderId } = await placeOrder();

    expect(orderId).toMatch(MINTED_ID);
    await expectMintedIds('SELECT id FROM order_items WHERE order_id = $1', [orderId]);
    await expectMintedIds('SELECT id FROM idempotency_keys');
    await expectMintedIds('SELECT id FROM outbox');
  });

  it('finds an order by its id in capitals and answers the lower-case one', async () => {
    const { accessToken, orderId } = await placeOrder();

    const { body } = await request(app.getHttpServer())
      .get(`/orders/${orderId.toUpperCase()}`)
      .set(authHeader(accessToken))
      .expect(200);

    expect(body.id).toBe(orderId);
  });

  it('404s an id nobody minted', async () => {
    const { accessToken } = await createTestPrincipal(app);

    await request(app.getHttpServer()).get(`/orders/${testId()}`).set(authHeader(accessToken)).expect(404);
  });

  it.each(NOT_ENTITY_IDS)('400s %j wherever an id belongs', async (notAnId) => {
    const buyer = authHeader((await createTestPrincipal(app)).accessToken);
    const admin = authHeader((await createTestAdminPrincipal(app)).accessToken);
    const http = request(app.getHttpServer());
    const segment = encodeURIComponent(notAnId);

    const answers = [
      await http.get(`/orders/${segment}`).set(buyer),
      await http.post(`/orders/${segment}/pay`).set(buyer),
      await http.post(`/orders/${segment}/cancel`).set(buyer),
      await http.get(`/admin/orders/${segment}`).set(admin),
      await http.get(`/admin/orders?userId=${segment}`).set(admin),
      await http.post(`/admin/orders/${segment}/cancel`).set(admin),
      await http.post(`/admin/orders/${segment}/refund`).set(admin),
      await http
        .post(`/admin/orders/${segment}/refund/settlement`)
        .set(admin)
        .send({ amountMinor: 1, note: 'bank transfer' }),
    ];

    expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 400));
    for (const { text } of answers) expect(text).toMatch(/id is expected|must be an id/);
  });
});

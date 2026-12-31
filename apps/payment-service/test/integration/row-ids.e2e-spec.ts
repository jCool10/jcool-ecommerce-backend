import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { paymentRoutes } from '@jcool/internal-contracts';
import { MINTED_ID, NOT_ENTITY_IDS, NUMERIC_ID_COLUMNS, testId } from '@jcool/testing/entity-ids';
import { authorizeSession } from '../setup/fixtures/payment.fixture';
import {
  closeAppAfterAll,
  createTestAppWithFakeGateway,
  internalPost,
  resetDatabaseBeforeEach,
} from '../setup/harness';

const sessionBody = () => ({
  amountMinor: 150_000,
  currency: 'VND',
  expiresAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
});

describe('Row ids (integration, real Postgres + Redis)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithFakeGateway('whsec_row_ids_e2e_00000000000000'));
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  const expectMintedIds = async (sql: string, params: unknown[] = []): Promise<void> => {
    const { rows } = await pool.query<{ id: string }>(sql, params);
    expect(rows.length).toBeGreaterThan(0);
    for (const { id } of rows) expect(id).toMatch(MINTED_ID);
  };

  it('keeps every id in a uuid column', async () => {
    expect((await pool.query(NUMERIC_ID_COLUMNS)).rows).toEqual([]);
  });

  it('mints the payment, its webhook events, outbox rows and refund', async () => {
    const orderId = testId();
    const { body } = await internalPost(app, paymentRoutes.session(orderId)).send(sessionBody()).expect(200);
    await authorizeSession(app, body.providerSessionId, orderId);
    await internalPost(app, paymentRoutes.capture(orderId)).expect(200);
    await internalPost(app, paymentRoutes.refund(orderId)).send({ requestedBy: testId() }).expect(200);

    const { rows } = await pool.query('SELECT id FROM payments WHERE order_id = $1', [orderId]);
    expect(rows).toEqual([{ id: body.paymentId }]);
    await expectMintedIds('SELECT id FROM payments WHERE order_id = $1', [orderId]);
    await expectMintedIds('SELECT id FROM webhook_events');
    await expectMintedIds('SELECT id FROM outbox');
    await expectMintedIds('SELECT id FROM payment_refunds WHERE order_id = $1', [orderId]);
  });

  it('reads one order under either spelling of its id', async () => {
    const orderId = testId();
    await internalPost(app, paymentRoutes.session(orderId)).send(sessionBody()).expect(200);
    await internalPost(app, paymentRoutes.cancel(orderId.toUpperCase())).expect(200);

    const { rows } = await pool.query('SELECT order_id, status FROM payment_orders');
    expect(rows).toEqual([{ order_id: orderId, status: 'CANCELLED' }]);
  });

  it.each(NOT_ENTITY_IDS)('400s %j wherever an id belongs', async (notAnId) => {
    const settlement = { settledBy: testId(), amountMinor: 1, note: 'bank transfer' };

    const answers = [
      await internalPost(app, paymentRoutes.session(notAnId)).send(sessionBody()),
      await internalPost(app, paymentRoutes.capture(notAnId)),
      await internalPost(app, paymentRoutes.cancel(notAnId)),
      await internalPost(app, paymentRoutes.refund(notAnId)).send({ requestedBy: testId() }),
      await internalPost(app, paymentRoutes.refund(testId())).send({ requestedBy: notAnId }),
      await internalPost(app, paymentRoutes.settleRefund(notAnId)).send(settlement),
      await internalPost(app, paymentRoutes.settleRefund(testId())).send({ ...settlement, settledBy: notAnId }),
      await internalPost(app, paymentRoutes.status).send({ orderIds: [notAnId] }),
    ];

    expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 400));
    for (const { text } of answers) expect(text).toMatch(/id is expected|must be an id/);
  });
});

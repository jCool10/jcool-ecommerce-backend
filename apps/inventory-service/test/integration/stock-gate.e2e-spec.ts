import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type GateAdmitBody, stockGateRoutes } from '@jcool/internal-contracts';
import {
  STOCK_GATE_CONTRACT_CASES,
  type StockGateContractDriver,
  postToStockGate,
  runStockGateCase,
} from '@jcool/internal-contracts/testing';
import { STOCK_READER, type StockReaderPort } from '../../src/modules/inventory/application/ports/stock-reader.port';
import {
  INVENTORY_PARTICIPANT,
  type InventoryParticipant,
} from '../../src/modules/inventory/application/public/inventory-participant.port';
import { ReleaseLapsedHoldsUseCase } from '../../src/modules/inventory/application/release-lapsed-holds.use-case';
import { StockGateService } from '../../src/modules/inventory/application/stock-gate.service';
import { authHeader } from '../setup/bearer.helper';
import { E2E_API_CALLER_TOKEN, E2E_CALLER_TOKEN } from '../setup/e2e-env';
import { getStockView, lapseHoldHeader, seedStock } from '../setup/fixtures/inventory.fixture';
import { createTestAdminPrincipal } from '../setup/fixtures/principal.fixture';
import {
  closeAppAfterAll,
  createTestAppWithPool,
  internalPost,
  redisOf,
  resetDatabaseBeforeEach,
} from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';
import { scrapeMetrics } from '../setup/metrics.helper';

const admitBody = (variantId: string, overrides: Partial<GateAdmitBody> = {}): GateAdmitBody => ({
  orderId: testId(),
  userId: testId(),
  lines: [{ variantId, quantity: 1 }],
  userLimit: 3,
  holdMs: 15_000,
  ...overrides,
});
const holdUntil = () => new Date(Date.now() + 3_600_000);

describe('Stock gate over the internal API (integration)', () => {
  let app: INestApplication;
  let pool: Pool;
  let participant: InventoryParticipant;
  let driver: StockGateContractDriver;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool({ STOCK_GATE_ENABLED: 'true' }));
    participant = app.get<InventoryParticipant>(INVENTORY_PARTICIPANT);
    const baseUrl = await app.getUrl();
    driver = {
      newId: testId,
      seedStock: async (variantId, onHand) => void (await seedStock(app, variantId, onHand)),
      tryReserve: async (orderId, lines) => {
        expect(await participant.tryReserve({ orderId, lines, holdUntil: holdUntil() })).toBe('RESERVED');
      },
      post: (path, body) => postToStockGate({ baseUrl, token: E2E_CALLER_TOKEN }, path, body),
    };
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);
  afterEach(() => vi.restoreAllMocks());

  const decide = async (variantId: string, overrides: Partial<GateAdmitBody> = {}): Promise<string> => {
    const { body } = await internalPost(app, stockGateRoutes.admit).send(admitBody(variantId, overrides)).expect(200);
    return (body as { decision: string }).decision;
  };
  const availOf = async (variantId: string) => Number(await redisOf(app).hget(`inv:gate:${variantId}`, 'avail'));

  it.each(STOCK_GATE_CONTRACT_CASES)('$name', (testCase) => runStockGateCase(driver, testCase));

  it('answers the order-service alone', async () => {
    const statuses = await Promise.all(
      [E2E_API_CALLER_TOKEN, null].flatMap((token) => [
        internalPost(app, stockGateRoutes.admit, token).send(admitBody(testId())),
        internalPost(app, stockGateRoutes.cancel, token).send({ orderId: testId() }),
      ]),
    );

    expect(statuses.map(({ status }) => status)).toEqual([403, 403, 401, 401]);
  });

  it('follows the stock through commit, release, restock, an admin write and a lapsed hold', async () => {
    const variantId = testId();
    await seedStock(app, variantId, 10);
    const line = (quantity: number) => [{ variantId, quantity }];
    const [sold, dropped, lapsed] = [testId(), testId(), testId()];

    await participant.tryReserve({ orderId: sold, lines: line(4), holdUntil: holdUntil() });
    await participant.tryReserve({ orderId: dropped, lines: line(3), holdUntil: holdUntil() });
    expect(await availOf(variantId)).toBe(3);

    await participant.commit(sold);
    await participant.release(dropped);
    expect(await availOf(variantId)).toBe(6);

    await participant.restock(sold);
    expect(await availOf(variantId)).toBe(10);

    const { accessToken } = await createTestAdminPrincipal(app);
    await request(app.getHttpServer())
      .put(`/admin/inventory/${variantId}`)
      .set(authHeader(accessToken))
      .send({ quantityOnHand: 2 })
      .expect(200);
    expect(await availOf(variantId)).toBe(2);

    await participant.tryReserve({ orderId: lapsed, lines: line(2), holdUntil: holdUntil() });
    expect(await decide(variantId)).toBe('SOLD_OUT');
    await lapseHoldHeader(app, lapsed);
    await app.get(ReleaseLapsedHoldsUseCase).execute({ batchSize: 50, budgetMs: 10_000 });
    expect(await decide(variantId)).toBe('ADMITTED');
  });

  it('reads a sold-out variant once, however many checkouts find Redis empty', async () => {
    const variantId = testId();
    await seedStock(app, variantId, 1, 1);
    const read = vi.spyOn(app.get<StockReaderPort>(STOCK_READER), 'stampsOf');

    const decisions = await Promise.all(Array.from({ length: 50 }, () => decide(variantId)));

    expect(new Set(decisions)).toEqual(new Set(['SOLD_OUT']));
    expect(read).toHaveBeenCalledOnce();
  });

  it('asks the database once for a variant that has no stock row, and lets it through', async () => {
    const variantId = testId();
    const read = vi.spyOn(app.get<StockReaderPort>(STOCK_READER), 'stampsOf');

    expect([await decide(variantId), await decide(variantId)]).toEqual(['ADMITTED', 'ADMITTED']);
    expect(read).toHaveBeenCalledOnce();

    // The row arriving ends the exemption at once.
    await seedStock(app, variantId, 1);
    await participant.tryReserve({ orderId: testId(), lines: [{ variantId, quantity: 1 }], holdUntil: holdUntil() });
    expect(await decide(variantId)).toBe('SOLD_OUT');
  });

  it('picks up stock changed behind its back at the next reconcile', async () => {
    const variantId = testId();
    await seedStock(app, variantId, 0);
    expect(await decide(variantId)).toBe('SOLD_OUT');

    await pool.query('UPDATE stock_levels SET quantity_on_hand = 5, version = version + 1 WHERE variant_id = $1', [
      variantId,
    ]);
    await app.get(StockGateService).reconcile();

    expect(await decide(variantId)).toBe('ADMITTED');
  });

  it('lets everyone through, and still reserves, while Redis fails', async () => {
    const variantId = testId();
    await seedStock(app, variantId, 1);
    await decide(variantId);
    const redis = redisOf(app);
    vi.spyOn(redis, 'sendCommand').mockRejectedValue(new Error('Connection is closed.'));

    const [decision, cancelled, reserved] = [
      await decide(variantId),
      await internalPost(app, stockGateRoutes.cancel).send({ orderId: testId() }),
      await participant.tryReserve({ orderId: testId(), lines: [{ variantId, quantity: 1 }], holdUntil: holdUntil() }),
    ];

    expect([decision, cancelled.status, reserved]).toEqual(['UNAVAILABLE', 204, 'RESERVED']);
  });

  it('lets everyone through, and still reserves, while Redis takes commands and never answers', async () => {
    const variantId = testId();
    await seedStock(app, variantId, 1);
    await decide(variantId);
    vi.spyOn(redisOf(app), 'sendCommand').mockReturnValue(new Promise(() => undefined));
    const startedAt = performance.now();

    const decision = await decide(variantId);
    const reserved = await participant.tryReserve({
      orderId: testId(),
      lines: [{ variantId, quantity: 1 }],
      holdUntil: holdUntil(),
    });

    expect([decision, reserved]).toEqual(['UNAVAILABLE', 'RESERVED']);
    // The gate's own deadline ends the wait, well before the client's.
    expect(performance.now() - startedAt).toBeLessThan(900);
    expect(await getStockView(app, variantId)).toMatchObject({ reserved: 1 });
  });

  describe('auditing its refusals', () => {
    const checks = async (result: string) =>
      (await scrapeMetrics(app)).value('stock_gate_refusal_checks_total', { result }) ?? 0;
    const counted = async () => ({ right: await checks('right'), wrong: await checks('wrong') });

    it('holds nothing against the gate when the unit comes back between its answer and the Try', async () => {
      const variantId = testId();
      await seedStock(app, variantId, 1);
      const [holder, buyer] = [testId(), testId()];
      const line = [{ variantId, quantity: 1 }];
      await participant.tryReserve({ orderId: holder, lines: line, holdUntil: holdUntil() });
      const before = await counted();

      expect(await decide(variantId, { orderId: buyer, audit: true })).toBe('SOLD_OUT');
      await participant.release(holder);
      expect(await participant.tryReserve({ orderId: buyer, lines: line, holdUntil: holdUntil() })).toBe('RESERVED');

      await expect.poll(counted, { timeout: 5_000 }).toEqual({ right: before.right + 1, wrong: before.wrong });
    });

    it('holds a refusal against the gate when it never heard of the units', async () => {
      const variantId = testId();
      await seedStock(app, variantId, 0);
      expect(await decide(variantId)).toBe('SOLD_OUT');
      await pool.query('UPDATE stock_levels SET quantity_on_hand = 5, version = version + 1 WHERE variant_id = $1', [
        variantId,
      ]);
      const before = await counted();

      expect(await decide(variantId, { audit: true })).toBe('SOLD_OUT');

      await expect.poll(counted, { timeout: 5_000 }).toEqual({ right: before.right, wrong: before.wrong + 1 });
    });

    it('still holds it against the gate when the buyer it refused takes the unit at once', async () => {
      const variantId = testId();
      await seedStock(app, variantId, 0);
      expect(await decide(variantId)).toBe('SOLD_OUT');
      await pool.query(
        `UPDATE stock_levels SET quantity_on_hand = 1, version = version + 1, updated_at = now() - interval '1 second'
         WHERE variant_id = $1`,
        [variantId],
      );
      const buyer = testId();
      const before = await counted();

      expect(await decide(variantId, { orderId: buyer, audit: true })).toBe('SOLD_OUT');
      // Its Try settles the level it leaves, so by the second look the gate is up to date again.
      expect(
        await participant.tryReserve({
          orderId: buyer,
          lines: [{ variantId, quantity: 1 }],
          holdUntil: holdUntil(),
        }),
      ).toBe('RESERVED');

      await expect.poll(counted, { timeout: 5_000 }).toEqual({ right: before.right, wrong: before.wrong + 1 });
    });

    it('counts the last units as gone while orders ahead have places for them', async () => {
      const variantId = testId();
      await seedStock(app, variantId, 1);
      expect(await decide(variantId, { audit: true })).toBe('ADMITTED');
      const before = await counted();

      expect(await decide(variantId, { audit: true })).toBe('SOLD_OUT');

      await expect.poll(counted, { timeout: 5_000 }).toEqual({ right: before.right + 1, wrong: before.wrong });
    });
  });
});

describe('Stock gate switched off (integration)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  it('answers UNAVAILABLE and writes nothing to Redis', async () => {
    const variantId = testId();
    await seedStock(app, variantId, 1);

    const { body } = await internalPost(app, stockGateRoutes.admit).send(admitBody(variantId)).expect(200);
    await app
      .get<InventoryParticipant>(INVENTORY_PARTICIPANT)
      .tryReserve({ orderId: testId(), lines: [{ variantId, quantity: 1 }], holdUntil: holdUntil() });

    expect(body).toEqual({ decision: 'UNAVAILABLE', soldOut: [] });
    expect(await redisOf(app).exists(`inv:gate:${variantId}`)).toBe(0);
  });
});

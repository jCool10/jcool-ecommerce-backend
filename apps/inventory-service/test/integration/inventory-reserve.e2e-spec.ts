import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StockReserveOutcome } from '@jcool/metrics-port';
import {
  STOCK_REPOSITORY,
  type ReservationLine,
  type StockRepositoryPort,
} from '../../src/modules/inventory/application/ports/stock-repository.port';
import { InsufficientStockError } from '../../src/modules/inventory/domain/errors/insufficient-stock.error';
import type { DrizzleDB } from '../../src/database';
import { readStock, reservationsFor, seedStock } from '../setup/fixtures/inventory.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';
import { testId } from '../setup/id-service-stub';

const SKU_A = testId();
const SKU_B = testId();
const ORDER_1 = testId();
const ORDER_2 = testId();
const HOLD_UNTIL = new Date(Date.now() + 60 * 60_000);

// Single-caller contract of every strategy. Races live in checkout-oversell and the
// inventory-optimistic-*, inventory-conditional-contention and inventory-mixed-strategy suites.
describe('Inventory reserve (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  let repo: StockRepositoryPort;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool());
    repo = app.get<StockRepositoryPort>(STOCK_REPOSITORY);
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  describe.each(['reservePessimistic', 'reserveOptimistic', 'reserveConditional'] as const)('%s', (method) => {
    let outcomes: StockReserveOutcome[];
    beforeEach(() => {
      outcomes = [];
    });

    const reserve = (orderId: string, lines: ReservationLine[]): Promise<void> =>
      db.transaction((tx) =>
        repo[method](tx, orderId, lines, {
          expiresAt: HOLD_UNTIL,
          reservationIds: lines.map(() => testId()),
          onStatement: (outcome) => outcomes.push(outcome),
        }),
      );

    it('holds stock for each order and bumps the version once per hold', async () => {
      await seedStock(app, SKU_A, 10);

      await reserve(ORDER_1, [{ variantId: SKU_A, quantity: 3 }]);
      await reserve(ORDER_2, [{ variantId: SKU_A, quantity: 2 }]);

      expect(outcomes).toEqual(['won', 'won']);
      expect(await readStock(app, SKU_A)).toMatchObject({ quantityOnHand: 10, quantityReserved: 5, version: 2 });
      const [held] = await reservationsFor(app, ORDER_1, SKU_A);
      expect(held).toMatchObject({ status: 'HELD', quantity: 3, expiresAt: HOLD_UNTIL });
    });

    it('refuses a shortfall and changes nothing', async () => {
      await seedStock(app, SKU_A, 2);

      await expect(reserve(ORDER_1, [{ variantId: SKU_A, quantity: 3 }])).rejects.toMatchObject({
        name: 'InsufficientStockError',
        requested: 3,
        available: 2,
      });

      expect(outcomes).toEqual(['shortfall']);
      expect(await readStock(app, SKU_A)).toMatchObject({ quantityReserved: 0, version: 0 });
      expect(await reservationsFor(app, ORDER_1, SKU_A)).toHaveLength(0);
    });

    // Creating a SKU writes no stock row, and the cart does not check stock, so checkout reaches this.
    it('refuses a SKU that has no stock row', async () => {
      await expect(reserve(ORDER_1, [{ variantId: SKU_A, quantity: 1 }])).rejects.toMatchObject({
        name: 'InsufficientStockError',
        requested: 1,
        available: 0,
      });
      expect(outcomes).toEqual(['shortfall']);
    });

    it('holds once when the same order reserves the same SKU again', async () => {
      await seedStock(app, SKU_A, 10);

      await reserve(ORDER_1, [{ variantId: SKU_A, quantity: 3 }]);
      await reserve(ORDER_1, [{ variantId: SKU_A, quantity: 3 }]);

      expect(outcomes).toEqual(['won', 'held']);
      expect(await readStock(app, SKU_A)).toMatchObject({ quantityReserved: 3, version: 1 });
      expect(await reservationsFor(app, ORDER_1, SKU_A)).toHaveLength(1);
    });

    it('holds every line of a multi-SKU order', async () => {
      await seedStock(app, SKU_A, 5);
      await seedStock(app, SKU_B, 5);

      await reserve(ORDER_1, [
        { variantId: SKU_B, quantity: 2 },
        { variantId: SKU_A, quantity: 1 },
      ]);

      expect((await readStock(app, SKU_A)).quantityReserved).toBe(1);
      expect((await readStock(app, SKU_B)).quantityReserved).toBe(2);
      expect(await reservationsFor(app, ORDER_1)).toHaveLength(2);
    });

    it('rolls back every line when a later line is short', async () => {
      await seedStock(app, SKU_A, 5);
      await seedStock(app, SKU_B, 1);

      await expect(
        reserve(ORDER_1, [
          { variantId: SKU_A, quantity: 2 },
          { variantId: SKU_B, quantity: 3 },
        ]),
      ).rejects.toBeInstanceOf(InsufficientStockError);

      expect(outcomes).toEqual(['won', 'shortfall']);
      expect((await readStock(app, SKU_A)).quantityReserved).toBe(0);
      expect(await reservationsFor(app, ORDER_1)).toHaveLength(0);
    });
  });

  it('refuses a direct write that reserves more than is on hand', async () => {
    await seedStock(app, SKU_A, 2);

    // Raw pg: Drizzle moves the constraint name into `.cause`.
    await expect(
      pool.query('UPDATE stock_levels SET quantity_reserved = 3 WHERE variant_id = $1', [SKU_A]),
    ).rejects.toThrow(/ck_stock_no_oversell/);
  });
});

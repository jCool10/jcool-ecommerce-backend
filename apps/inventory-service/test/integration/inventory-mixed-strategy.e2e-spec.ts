import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DrizzleDB, DrizzleTx } from '../../src/database';
import * as schema from '../../src/database/schema';
import {
  STOCK_REPOSITORY,
  type StockRepositoryPort,
} from '../../src/modules/inventory/application/ports/stock-repository.port';
import { InsufficientStockError } from '../../src/modules/inventory/domain/errors/insufficient-stock.error';
import {
  countHeldReservations,
  getStockView,
  releaseOnceBlocked,
  seedStock,
} from '../setup/fixtures/inventory.fixture';
import { testId } from '@jcool/testing/entity-ids';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';

const SKU = testId();
const ORDER_A = testId();
const ORDER_B = testId();
// On the last unit a blind write shows up as an oversell rather than an extra hold.
const LAST_UNIT = 1;

type Hold = (tx: DrizzleTx, orderId: string) => Promise<unknown>;
const STRATEGIES = ['pessimistic', 'optimistic', 'conditional'] as const;
type Strategy = (typeof STRATEGIES)[number];

// The holder commits only once the contender is parked on its row lock, so the contender
// re-evaluates against an empty shelf.
async function raceForTheLastUnit(db: DrizzleDB, pool: Pool, holder: Hold, contender: Hold) {
  let releaseHolder!: () => void;
  const holderMayCommit = new Promise<void>((resolve) => (releaseHolder = resolve));
  let holderHasHeld!: () => void;
  const holderHeld = new Promise<void>((resolve) => (holderHasHeld = resolve));

  const first = db.transaction(async (tx) => {
    await holder(tx, ORDER_A);
    holderHasHeld();
    await holderMayCommit;
  });
  await holderHeld;

  const second = db.transaction((tx) => contender(tx, ORDER_B));
  // Observed by the allSettled below; marked handled so an early rejection is not reported elsewhere.
  second.catch(() => {});

  await releaseOnceBlocked(pool, releaseHolder);
  await first;

  const [result] = await Promise.allSettled([second]);
  return result;
}

// A rolling deploy runs two lock strategies against one database, so each must be safe against every
// other. All live on the repository, so one app races them.
describe('Inventory reserve across a mixed-strategy fleet (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  const holds = {} as Record<Strategy, Hold>;

  beforeAll(async () => {
    // Pinned against a local .env; with nothing available the shortfall throws before any retry.
    ({ app, pool, db } = await createTestAppWithPool({ INVENTORY_OPTIMISTIC_MAX_RETRIES: '3' }));
    const repo = app.get<StockRepositoryPort>(STOCK_REPOSITORY);
    const lines = [{ variantId: SKU, quantity: LAST_UNIT }];
    const options = () => ({ expiresAt: new Date(Date.now() + 60 * 60_000), reservationIds: [testId()] });
    holds.pessimistic = (tx, orderId) => repo.reservePessimistic(tx, orderId, lines, options());
    holds.optimistic = (tx, orderId) => repo.reserveOptimistic(tx, orderId, lines, options());
    holds.conditional = (tx, orderId) => repo.reserveConditional(tx, orderId, lines, options());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  // The loser must lose in the domain, not at the ck_stock_no_oversell backstop.
  async function expectSoldOutWithoutOverselling(result: PromiseSettledResult<unknown>): Promise<void> {
    expect(result.status).toBe('rejected');
    expect(result.status === 'rejected' ? result.reason : undefined).toBeInstanceOf(InsufficientStockError);

    expect(await getStockView(app, SKU)).toEqual({ onHand: LAST_UNIT, reserved: LAST_UNIT, available: 0 });
    expect(await countHeldReservations(app, SKU)).toBe(1);
    const rows = await db.select().from(schema.reservations).where(eq(schema.reservations.variantId, SKU));
    expect(rows.map((row) => row.orderId)).toEqual([ORDER_A]);
  }

  // An UPDATE contender parks on the holder's row lock and re-evaluates its predicate afterwards.
  it.each(
    STRATEGIES.flatMap((holder) => STRATEGIES.filter((c) => c !== holder).map((contender) => [contender, holder])),
  )('refuses a %s contender for a unit a %s holder took', async (contender, holder) => {
    await seedStock(app, SKU, LAST_UNIT);

    await expectSoldOutWithoutOverselling(await raceForTheLastUnit(db, pool, holds[holder], holds[contender]));
  });
});

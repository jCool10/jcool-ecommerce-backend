import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { reservationRoutes } from '@jcool/internal-contracts';
import { countHeldReservations, readStock, reservationsFor, seedStock } from '../setup/fixtures/inventory.fixture';
import { closeAppAfterAll, createTestAppWithPool, internalPost, resetDatabaseBeforeEach } from '../setup/harness';
import { testId } from '../setup/id-service-stub';
import { scrapeMetrics } from '../setup/metrics.helper';

const CONTENDERS = 50;
// Every Try queues on one row lock and on a pool smaller than the crowd; the budget is not under test.
const BUDGET_MS = 10_000;
const STATEMENTS = 'inventory_reserve_statements_total';
const OUTCOMES = ['won', 'cas_lost', 'shortfall', 'held'] as const;

type Outcome = (typeof OUTCOMES)[number];

describe('Conditional reserve on one hot SKU over the internal API (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool({
      INVENTORY_LOCK_STRATEGY: 'conditional',
      INVENTORY_TRY_LOCK_TIMEOUT_MS: String(BUDGET_MS),
    }));
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  const holdUntil = () => new Date(Date.now() + 3_600_000).toISOString();

  async function statementCounts(): Promise<Record<Outcome, number>> {
    const scrape = await scrapeMetrics(app);
    return Object.fromEntries(
      OUTCOMES.map((outcome) => [outcome, scrape.value(STATEMENTS, { strategy: 'conditional', outcome }) ?? 0]),
    ) as Record<Outcome, number>;
  }

  async function countedDuring(run: () => Promise<unknown>): Promise<Record<Outcome, number>> {
    const before = await statementCounts();
    await run();
    const after = await statementCounts();
    return Object.fromEntries(OUTCOMES.map((outcome) => [outcome, after[outcome] - before[outcome]])) as Record<
      Outcome,
      number
    >;
  }

  // A CHECK violation (23514) or a deadlock (40P01) would surface as a 500, so this also checks none fired.
  async function tryConcurrently(tries: Array<{ orderId: string; variantIds: string[] }>): Promise<string[]> {
    const until = holdUntil();
    const answers = await Promise.all(
      tries.map(({ orderId, variantIds }) =>
        internalPost(app, reservationRoutes.try(orderId)).send({
          lines: variantIds.map((variantId) => ({ variantId, quantity: 1 })),
          holdUntil: until,
        }),
      ),
    );
    return answers.map(({ status, body }) => `${status} ${(body as { outcome?: string }).outcome}`);
  }

  const oneUnitEach = (orderIds: string[], variantId: string) =>
    orderIds.map((orderId) => ({ orderId, variantIds: [variantId] }));
  const newOrders = (count: number) => Array.from({ length: count }, () => testId());

  it(`reserves for all ${CONTENDERS} concurrent Trys with stock to spare, one UPDATE each and no lost race`, async () => {
    const sku = testId();
    await seedStock(app, sku, 1_000);
    let outcomes: string[] = [];

    const counted = await countedDuring(async () => {
      outcomes = await tryConcurrently(oneUnitEach(newOrders(CONTENDERS), sku));
    });

    expect(outcomes).toEqual(Array.from({ length: CONTENDERS }, () => '201 RESERVED'));
    expect(counted).toEqual({ won: CONTENDERS, cas_lost: 0, shortfall: 0, held: 0 });
    expect(await readStock(app, sku)).toMatchObject({ quantityReserved: CONTENDERS, version: CONTENDERS });
    expect(await countHeldReservations(app, sku)).toBe(CONTENDERS);
  });

  it(`sells exactly the 10 in stock to ${CONTENDERS} concurrent Trys and refuses the rest as out of stock`, async () => {
    const sku = testId();
    await seedStock(app, sku, 10);
    let outcomes: string[] = [];

    const counted = await countedDuring(async () => {
      outcomes = await tryConcurrently(oneUnitEach(newOrders(CONTENDERS), sku));
    });

    expect(outcomes.filter((outcome) => outcome === '201 RESERVED')).toHaveLength(10);
    expect(outcomes.filter((outcome) => outcome === '409 OUT_OF_STOCK')).toHaveLength(CONTENDERS - 10);
    expect(counted).toEqual({ won: 10, cas_lost: 0, shortfall: CONTENDERS - 10, held: 0 });
    expect(await readStock(app, sku)).toMatchObject({ quantityOnHand: 10, quantityReserved: 10, version: 10 });
    expect(await countHeldReservations(app, sku)).toBe(10);
  });

  it('reserves once for one order tried concurrently', async () => {
    const [order, sku] = [testId(), testId()];
    await seedStock(app, sku, 1_000);

    const outcomes = await tryConcurrently(oneUnitEach(Array<string>(10).fill(order), sku));

    expect(outcomes).toEqual(Array.from({ length: 10 }, () => '201 RESERVED'));
    expect(await readStock(app, sku)).toMatchObject({ quantityReserved: 1, version: 1 });
    expect(await reservationsFor(app, order)).toHaveLength(1);
  });

  it('never deadlocks orders that list the same two SKUs in opposite orders', async () => {
    const [a, b] = [testId(), testId()];
    await seedStock(app, a, 1_000);
    await seedStock(app, b, 1_000);
    const orders = newOrders(CONTENDERS);

    const outcomes = await tryConcurrently(
      orders.map((orderId, index) => ({ orderId, variantIds: index % 2 === 0 ? [a, b] : [b, a] })),
    );

    expect(outcomes).toEqual(Array.from({ length: CONTENDERS }, () => '201 RESERVED'));
    expect(await readStock(app, a)).toMatchObject({ quantityReserved: CONTENDERS });
    expect(await readStock(app, b)).toMatchObject({ quantityReserved: CONTENDERS });
  });
});

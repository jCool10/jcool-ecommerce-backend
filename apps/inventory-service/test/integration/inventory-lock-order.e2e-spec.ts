import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { reservationRoutes } from '@jcool/internal-contracts';
import { readStock, seedStock } from '../setup/fixtures/inventory.fixture';
import { closeAppAfterAll, createTestAppWithPool, internalPost, resetDatabaseBeforeEach } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';

const CONTENDERS = 50;
// Every Try queues on the same two rows and on a pool smaller than the crowd; the budget is not under test.
const BUDGET_MS = 10_000;

describe.each(['pessimistic', 'conditional'])('Stock row lock order, %s (integration, real Postgres)', (strategy) => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool({
      INVENTORY_LOCK_STRATEGY: strategy,
      INVENTORY_TRY_LOCK_TIMEOUT_MS: String(BUDGET_MS),
    }));
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  // A deadlock (40P01) would surface as a 503.
  it('never deadlocks orders that list the same two SKUs in opposite orders', async () => {
    const [a, b] = [testId(), testId()];
    await seedStock(app, a, 1_000);
    await seedStock(app, b, 1_000);
    const holdUntil = new Date(Date.now() + 3_600_000).toISOString();

    const answers = await Promise.all(
      Array.from({ length: CONTENDERS }, (_, index) =>
        internalPost(app, reservationRoutes.try(testId())).send({
          lines: (index % 2 === 0 ? [a, b] : [b, a]).map((variantId) => ({ variantId, quantity: 1 })),
          holdUntil,
        }),
      ),
    );

    expect(answers.map(({ status }) => status)).toEqual(Array.from({ length: CONTENDERS }, () => 201));
    expect(await readStock(app, a)).toMatchObject({ quantityReserved: CONTENDERS });
    expect(await readStock(app, b)).toMatchObject({ quantityReserved: CONTENDERS });
  });
});

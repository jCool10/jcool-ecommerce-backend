import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { stockRoutes } from '@jcool/internal-contracts';
import {
  AVAILABILITY_CONTRACT_CASES,
  type AvailabilityContractDriver,
  askAvailability,
  runAvailabilityCase,
} from '@jcool/internal-contracts/testing';
import { E2E_API_CALLER_TOKEN } from '../setup/e2e-env';
import { holdRowLock, seedStock } from '../setup/fixtures/inventory.fixture';
import { closeAppAfterAll, createTestAppWithPool, internalPost, resetDatabaseBeforeEach } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';

describe('Stock availability over the internal API (integration)', () => {
  let app: INestApplication;
  let pool: Pool;
  let driver: AvailabilityContractDriver;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
    const baseUrl = await app.getUrl();
    driver = {
      newId: testId,
      seedStock: async (variantId, { onHand, reserved }) => void (await seedStock(app, variantId, onHand, reserved)),
      ask: (body) => askAvailability({ baseUrl, token: E2E_API_CALLER_TOKEN }, body),
    };
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  it.each(AVAILABILITY_CONTRACT_CASES)('$name', (testCase) => runAvailabilityCase(driver, testCase));

  it('answers while a checkout holds the stock row, with what was committed before it', async () => {
    const variantId = testId();
    await seedStock(app, variantId, 1);
    const release = await holdRowLock(
      pool,
      'UPDATE stock_levels SET quantity_reserved = 1 WHERE variant_id = $1 RETURNING 1',
      [variantId],
    );

    try {
      const { body } = await internalPost(app, stockRoutes.availability, E2E_API_CALLER_TOKEN)
        .send({ variantIds: [variantId] })
        .timeout(2_000)
        .expect(200);
      expect(body).toEqual({ levels: { [variantId]: 'LOW_STOCK' } });
    } finally {
      await release();
    }
  });
});

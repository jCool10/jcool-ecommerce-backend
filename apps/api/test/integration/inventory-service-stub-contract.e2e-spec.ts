import { beforeAll, describe, it } from 'vitest';
import {
  AVAILABILITY_CONTRACT_CASES,
  type AvailabilityContractDriver,
  askAvailability,
  runAvailabilityCase,
} from '@jcool/internal-contracts/testing';
import { testId } from '@jcool/testing/entity-ids';
import { inventoryServiceStub } from '../setup/inventory-service-stub';

// The same table runs against the real service in its own suite, so the stub cannot drift from it.
describe('The inventory-service stub answers as the contract says (integration)', () => {
  let driver: AvailabilityContractDriver;

  beforeAll(async () => {
    const stub = await inventoryServiceStub();
    stub.reset();
    driver = {
      newId: testId,
      seedStock: (variantId, { onHand, reserved }) => Promise.resolve(stub.setStock(variantId, onHand, reserved)),
      ask: (body) => askAvailability({ baseUrl: stub.url, token: process.env.INVENTORY_SERVICE_TOKEN! }, body),
    };
  });

  it.each(AVAILABILITY_CONTRACT_CASES)('$name', (testCase) => runAvailabilityCase(driver, testCase));
});

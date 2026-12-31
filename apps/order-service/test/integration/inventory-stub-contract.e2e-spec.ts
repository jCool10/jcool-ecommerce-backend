import { beforeAll, beforeEach, describe, it } from 'vitest';
import {
  INVENTORY_CONTRACT_CASES,
  type InventoryContractDriver,
  STOCK_GATE_CONTRACT_CASES,
  type StockGateContractDriver,
  httpContractDriver,
  postToStockGate,
  runContractCase,
  runStockGateCase,
} from '@jcool/internal-contracts/testing';
import { testId } from '@jcool/testing/entity-ids';
import { type InventoryServiceStub, inventoryServiceStub } from '../setup/inventory-service-stub';

// The same tables the real inventory-service passes, so a saga suite green on the stub is green on it.
describe('Inventory-service stub against the shared contract', () => {
  let stub: InventoryServiceStub;
  let driver: InventoryContractDriver;
  let gateDriver: StockGateContractDriver;

  beforeAll(async () => {
    stub = await inventoryServiceStub();
    const target = { baseUrl: stub.url, token: process.env.INVENTORY_SERVICE_TOKEN ?? '' };
    const seedStock = (variantId: string, onHand: number) => Promise.resolve(stub.seedStock(variantId, onHand));
    driver = httpContractDriver({
      ...target,
      newId: testId,
      seedStock,
      stockOf: (variantId) => {
        const level = stub.stockOf(variantId);
        return Promise.resolve(level ? { onHand: level.onHand, reserved: level.reserved } : null);
      },
      lockStock: (variantId) => {
        const unlock = stub.lockStock(variantId);
        return Promise.resolve(() => Promise.resolve(unlock()));
      },
    });
    gateDriver = {
      newId: testId,
      seedStock,
      tryReserve: (orderId, lines) => {
        const outcome = stub.tryReserve(orderId, lines, new Date(Date.now() + 60_000));
        return outcome === 'RESERVED' ? Promise.resolve() : Promise.reject(new Error(`Try answered ${outcome}`));
      },
      post: (path, body) => postToStockGate(target, path, body),
    };
  });
  beforeEach(() => stub.reset());

  it.each(INVENTORY_CONTRACT_CASES)('$name', (contractCase) => runContractCase(driver, contractCase));

  it.each(STOCK_GATE_CONTRACT_CASES)('stock gate: $name', (gateCase) => runStockGateCase(gateDriver, gateCase));
});

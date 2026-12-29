import { isDeepStrictEqual } from 'node:util';
import { ContractMismatch } from '../common/contract-mismatch';
import { MAX_AVAILABILITY_BATCH, type StockAvailability, availabilityOf, stockRoutes } from './availability';
import type { StockLevel } from './contract-cases';

/** The low-stock threshold the cases below are written against. */
export const CONTRACT_LOW_STOCK_THRESHOLD = 5;

/** Separate from the reservation cases: another caller asks, and its stub holds no reservations. */
export interface AvailabilityContractDriver {
  newId(): string;
  seedStock(variantId: string, level: StockLevel): Promise<void>;
  ask(body: unknown): Promise<{ status: number; body: unknown }>;
}

/** Variants are named; the runner gives each name a fresh id per case. */
export type AvailabilityContractCase = { name: string } & (
  | { stock: Record<string, StockLevel>; expect: Record<string, StockAvailability> }
  | { refused: (newId: () => string) => unknown }
);

const one = (level: StockLevel, expected: StockAvailability) => ({ stock: { sku: level }, expect: { sku: expected } });

export const AVAILABILITY_CONTRACT_CASES: AvailabilityContractCase[] = [
  { name: 'above the threshold is in stock', ...one({ onHand: 6, reserved: 0 }, 'IN_STOCK') },
  { name: 'at the threshold is low', ...one({ onHand: 5, reserved: 0 }, 'LOW_STOCK') },
  { name: 'the last unit is low', ...one({ onHand: 1, reserved: 0 }, 'LOW_STOCK') },
  { name: 'nothing on hand is out of stock', ...one({ onHand: 0, reserved: 0 }, 'OUT_OF_STOCK') },
  { name: 'held units are not for sale', ...one({ onHand: 100, reserved: 97 }, 'LOW_STOCK') },
  { name: 'every unit held is out of stock', ...one({ onHand: 100, reserved: 100 }, 'OUT_OF_STOCK') },
  { name: 'a variant with no stock row is out of stock', stock: {}, expect: { unknown: 'OUT_OF_STOCK' } },
  {
    name: 'one read answers every variant in the batch',
    stock: {
      plenty: { onHand: 50, reserved: 0 },
      scarce: { onHand: 2, reserved: 0 },
      gone: { onHand: 3, reserved: 3 },
    },
    expect: { plenty: 'IN_STOCK', scarce: 'LOW_STOCK', gone: 'OUT_OF_STOCK', unknown: 'OUT_OF_STOCK' },
  },
  { name: 'an empty batch is refused', refused: () => ({ variantIds: [] }) },
  { name: 'an id that is not routable is refused', refused: (newId) => ({ variantIds: [newId(), 'sku-1'] }) },
  {
    name: 'a batch over the cap is refused',
    refused: (newId) => ({ variantIds: Array.from({ length: MAX_AVAILABILITY_BATCH + 1 }, newId) }),
  },
];

export async function runAvailabilityCase(
  driver: AvailabilityContractDriver,
  testCase: AvailabilityContractCase,
): Promise<void> {
  if ('refused' in testCase) {
    const { status } = await driver.ask(testCase.refused(() => driver.newId()));
    if (status !== 400) throw new ContractMismatch(1, 'refused', 400, status);
    return;
  }

  const names = Object.keys(testCase.expect);
  const ids = new Map(names.map((name) => [name, driver.newId()]));
  for (const [name, level] of Object.entries(testCase.stock)) await driver.seedStock(ids.get(name)!, level);

  const variantIds = [...ids.values()];
  const { status, body } = await driver.ask({ variantIds });
  const levels = status === 200 ? availabilityOf(body, variantIds) : undefined;
  if (!levels) throw new Error(`${stockRoutes.availability} answered ${status} ${JSON.stringify(body)}`);

  const actual = Object.fromEntries(names.map((name) => [name, levels.get(ids.get(name)!)]));
  if (!isDeepStrictEqual(actual, testCase.expect)) {
    throw new ContractMismatch(1, 'availability', testCase.expect, actual);
  }
}

/** Asks over HTTP exactly as the api does. */
export async function askAvailability(
  { baseUrl, token }: { baseUrl: string; token: string },
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(new URL(stockRoutes.availability, baseUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as unknown };
}

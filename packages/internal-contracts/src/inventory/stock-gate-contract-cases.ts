import { isDeepStrictEqual } from 'node:util';
import { ContractMismatch } from '../common/contract-mismatch';
import {
  type GateAdmitBody,
  type GateAdmitResponse,
  MAX_GATE_HOLD_MS,
  type StockGateDecision,
  isGateAdmitResponse,
  stockGateRoutes,
} from './stock-gate';

export interface StockGateContractDriver {
  newId(): string;
  seedStock(variantId: string, onHand: number): Promise<void>;
  /** The Try of an admitted order, which takes the units for good. */
  tryReserve(orderId: string, lines: { variantId: string; quantity: number }[]): Promise<void>;
  post(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
}

/** Orders, users and variants are named; the runner gives each name a fresh id per case. */
type GateStep =
  | {
      op: 'admit';
      order: string;
      user?: string;
      lines: Record<string, number>;
      expect: StockGateDecision;
      soldOut?: string[];
      audit?: boolean;
    }
  | { op: 'cancel'; order: string }
  | { op: 'try'; order: string; lines: Record<string, number> };

export type StockGateContractCase = { name: string } & (
  { stock: Record<string, number>; steps: GateStep[] } | { refused: (body: GateAdmitBody) => unknown }
);

const USER_LIMIT = 3;
const HOLD_MS = 15_000;

const admit = (
  order: string,
  lines: Record<string, number>,
  expect: StockGateDecision,
  rest: { user?: string; soldOut?: string[]; audit?: boolean } = {},
): GateStep => ({ op: 'admit', order, lines, expect, ...rest });

export const STOCK_GATE_CONTRACT_CASES: StockGateContractCase[] = [
  {
    name: 'the last unit admits one order and refuses the next',
    stock: { sku: 1 },
    steps: [
      admit('first', { sku: 1 }, 'ADMITTED'),
      admit('second', { sku: 1 }, 'SOLD_OUT', { user: 'other', soldOut: ['sku'] }),
    ],
  },
  {
    name: 'an order short on one line takes a place on none',
    stock: { plenty: 2, scarce: 1 },
    steps: [
      admit('mixed', { plenty: 2, scarce: 2 }, 'SOLD_OUT', { soldOut: ['scarce'] }),
      admit('single', { plenty: 2 }, 'ADMITTED'),
    ],
  },
  {
    name: 'asking again for the same order takes no second place',
    stock: { sku: 2 },
    steps: [
      admit('order', { sku: 1 }, 'ADMITTED'),
      admit('order', { sku: 1 }, 'ADMITTED'),
      admit('other', { sku: 1 }, 'ADMITTED', { user: 'other' }),
    ],
  },
  {
    name: 'a cancelled place goes to the next order, however often it is cancelled',
    stock: { sku: 1 },
    steps: [
      admit('first', { sku: 1 }, 'ADMITTED'),
      { op: 'cancel', order: 'first' },
      { op: 'cancel', order: 'first' },
      admit('second', { sku: 1 }, 'ADMITTED', { user: 'other' }),
      admit('third', { sku: 1 }, 'SOLD_OUT', { user: 'third', soldOut: ['sku'] }),
    ],
  },
  {
    name: 'cancelling an order the gate never saw changes nothing',
    stock: { sku: 1 },
    steps: [{ op: 'cancel', order: 'stranger' }, admit('order', { sku: 1 }, 'ADMITTED')],
  },
  {
    name: 'cancelling after the Try gives no unit back',
    stock: { sku: 1 },
    steps: [
      admit('first', { sku: 1 }, 'ADMITTED'),
      { op: 'try', order: 'first', lines: { sku: 1 } },
      { op: 'cancel', order: 'first' },
      admit('second', { sku: 1 }, 'SOLD_OUT', { user: 'other', soldOut: ['sku'] }),
    ],
  },
  {
    name: 'a user holds places for the limit of orders, and a Try or a cancel frees one',
    stock: { sku: 100 },
    steps: [
      admit('a', { sku: 1 }, 'ADMITTED'),
      admit('b', { sku: 1 }, 'ADMITTED'),
      admit('c', { sku: 1 }, 'ADMITTED'),
      admit('d', { sku: 1 }, 'USER_LIMIT'),
      admit('elsewhere', { sku: 1 }, 'ADMITTED', { user: 'other' }),
      { op: 'cancel', order: 'a' },
      admit('d', { sku: 1 }, 'ADMITTED'),
      { op: 'try', order: 'b', lines: { sku: 1 } },
      admit('e', { sku: 1 }, 'ADMITTED'),
    ],
  },
  {
    name: 'a variant with no stock row is let through for the Try to refuse',
    stock: {},
    steps: [admit('order', { unknown: 1 }, 'ADMITTED')],
  },
  {
    name: 'an audit changes no answer',
    stock: { sku: 1 },
    steps: [
      admit('first', { sku: 1 }, 'ADMITTED', { audit: true }),
      admit('second', { sku: 1 }, 'SOLD_OUT', { user: 'other', soldOut: ['sku'], audit: true }),
    ],
  },
  { name: 'an order with no line is refused', refused: (body) => ({ ...body, lines: [] }) },
  { name: 'a line named twice is refused', refused: (body) => ({ ...body, lines: [...body.lines, ...body.lines] }) },
  {
    name: 'a line named twice in two spellings of its id is refused',
    refused: ({ lines: [line], ...body }) => ({
      ...body,
      lines: [line, { ...line, variantId: line.variantId.toUpperCase() }],
    }),
  },
  { name: 'an id that is none is refused', refused: (body) => ({ ...body, orderId: 'order-1' }) },
  { name: 'a hold over the cap is refused', refused: (body) => ({ ...body, holdMs: MAX_GATE_HOLD_MS + 1 }) },
  { name: 'an audit that is not a boolean is refused', refused: (body) => ({ ...body, audit: 'yes' }) },
];

export async function runStockGateCase(
  driver: StockGateContractDriver,
  testCase: StockGateContractCase,
): Promise<void> {
  if ('refused' in testCase) {
    const valid: GateAdmitBody = {
      orderId: driver.newId(),
      userId: driver.newId(),
      lines: [{ variantId: driver.newId(), quantity: 1 }],
      userLimit: USER_LIMIT,
      holdMs: HOLD_MS,
    };
    const { status } = await driver.post(stockGateRoutes.admit, testCase.refused(valid));
    if (status !== 400) throw new ContractMismatch(1, 'refused', 400, status);
    return;
  }

  const ids = new Map<string, string>();
  const idFor = (kind: 'order' | 'user' | 'variant', name: string): string => {
    const key = `${kind}:${name}`;
    const id = ids.get(key) ?? driver.newId();
    ids.set(key, id);
    return id;
  };
  const linesOf = (lines: Record<string, number>) =>
    Object.entries(lines).map(([name, quantity]) => ({ variantId: idFor('variant', name), quantity }));

  for (const [name, onHand] of Object.entries(testCase.stock)) {
    await driver.seedStock(idFor('variant', name), onHand);
  }

  for (const [index, step] of testCase.steps.entries()) {
    const orderId = idFor('order', step.order);
    if (step.op === 'try') {
      await driver.tryReserve(orderId, linesOf(step.lines));
      continue;
    }
    if (step.op === 'cancel') {
      const { status } = await driver.post(stockGateRoutes.cancel, { orderId });
      if (status !== 204) throw new ContractMismatch(index + 1, 'cancel', 204, status);
      continue;
    }
    const { status, body } = await driver.post(stockGateRoutes.admit, {
      orderId,
      userId: idFor('user', step.user ?? 'buyer'),
      lines: linesOf(step.lines),
      userLimit: USER_LIMIT,
      holdMs: HOLD_MS,
      audit: step.audit,
    } satisfies GateAdmitBody);
    if (status !== 200 || !isGateAdmitResponse(body)) {
      throw new Error(`${stockGateRoutes.admit} answered ${status} ${JSON.stringify(body)}`);
    }
    const expected: GateAdmitResponse = {
      decision: step.expect,
      soldOut: (step.soldOut ?? []).map((name) => idFor('variant', name)),
    };
    const actual: GateAdmitResponse = { decision: body.decision, soldOut: body.soldOut };
    if (!isDeepStrictEqual(actual, expected)) throw new ContractMismatch(index + 1, 'admit', expected, actual);
  }
}

/** Posts as the order-service does. */
export async function postToStockGate(
  { baseUrl, token }: { baseUrl: string; token: string },
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(new URL(path, baseUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as unknown };
}

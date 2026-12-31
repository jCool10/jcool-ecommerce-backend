import type { INestApplication } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  STOCK_GATE,
  type GateAdmission,
  type StockGatePort,
} from '../../src/modules/inventory/application/ports/stock-gate.port';
import { closeAppAfterAll, redisOf } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';
import { sleep } from '../setup/sleep';
import { createTestApp } from '../setup/test-app.factory';

const HOLD_MS = 15_000;

describe('Stock gate scripts (integration, real Redis)', () => {
  let app: INestApplication;
  let gate: StockGatePort;

  beforeAll(async () => {
    app = await createTestApp({ STOCK_GATE_ENABLED: 'true' });
    gate = app.get<StockGatePort>(STOCK_GATE);
  });
  closeAppAfterAll(() => app);

  const admission = (lines: GateAdmission['lines'], overrides: Partial<GateAdmission> = {}): GateAdmission => ({
    orderId: testId(),
    userId: testId(),
    lines,
    userLimit: 3,
    holdMs: HOLD_MS,
    ...overrides,
  });
  const stocked = async (available: number, version = 1): Promise<string> => {
    const variantId = testId();
    await gate.settle({ levels: [{ variantId, available, version }] });
    return variantId;
  };
  const stateOf = async (variantId: string) => {
    const { avail, version, pending } = await redisOf(app).hgetall(`inv:gate:${variantId}`);
    return { avail: Number(avail), version: Number(version), pending: Number(pending) };
  };

  it('admits exactly the units there are when 500 orders race for 100', async () => {
    const variantId = await stocked(100);

    const answers = await Promise.all(
      Array.from({ length: 500 }, () => gate.admit(admission([{ variantId, quantity: 1 }]))),
    );

    expect(answers.filter(({ decision }) => decision === 'ADMITTED')).toHaveLength(100);
    expect(answers.filter(({ decision }) => decision === 'SOLD_OUT')).toHaveLength(400);
    expect(await stateOf(variantId)).toEqual({ avail: 100, version: 1, pending: 100 });
  });

  it('recounts the places at a reconcile, so places deleted on their own stop counting', async () => {
    const [emptied, kept] = [await stocked(5), await stocked(5)];
    for (const variantId of [emptied, kept]) await gate.admit(admission([{ variantId, quantity: 4 }]));
    await redisOf(app).del(`inv:gate:${emptied}:adm`);

    await gate.settle({
      levels: [emptied, kept].map((variantId) => ({ variantId, available: 5, version: 1 })),
      onlyKnown: true,
    });

    expect(await stateOf(emptied)).toEqual({ avail: 5, version: 1, pending: 0 });
    expect(await stateOf(kept)).toEqual({ avail: 5, version: 1, pending: 4 });
  });

  it('holds one user to the limit however many orders they race', async () => {
    const variantId = await stocked(100);
    const userId = testId();

    const answers = await Promise.all(
      Array.from({ length: 50 }, () => gate.admit(admission([{ variantId, quantity: 1 }], { userId }))),
    );

    expect(answers.filter(({ decision }) => decision === 'ADMITTED')).toHaveLength(3);
    expect(await stateOf(variantId)).toMatchObject({ pending: 3 });
  });

  it('swaps a place for the level the Try left, in one step', async () => {
    const variantId = await stocked(5);
    const order = admission([{ variantId, quantity: 2 }]);
    await gate.admit(order);

    await gate.settle({ orderId: order.orderId, levels: [{ variantId, available: 3, version: 2 }] });
    await gate.cancel(order.orderId);
    await gate.cancel(order.orderId);

    expect(await stateOf(variantId)).toEqual({ avail: 3, version: 2, pending: 0 });
  });

  it('ignores a level older than the one it has, but still frees the place', async () => {
    const variantId = await stocked(5, 9);
    const order = admission([{ variantId, quantity: 1 }]);
    await gate.admit(order);

    await gate.settle({ orderId: order.orderId, levels: [{ variantId, available: 80, version: 8 }] });

    expect(await stateOf(variantId)).toEqual({ avail: 5, version: 9, pending: 0 });
  });

  it('gives a place up once its hold has lapsed', async () => {
    const variantId = await stocked(1);
    const userId = testId();
    await gate.admit(admission([{ variantId, quantity: 1 }], { userId, holdMs: 100 }));
    expect((await gate.admit(admission([{ variantId, quantity: 1 }]))).decision).toBe('SOLD_OUT');

    await sleep(150);

    const next = admission([{ variantId, quantity: 1 }], { userId, userLimit: 1 });
    expect((await gate.admit(next)).decision).toBe('ADMITTED');
    expect(await stateOf(variantId)).toMatchObject({ pending: 1 });
  });

  it('counts the places still open when it learns a level again after losing it', async () => {
    const variantId = await stocked(2);
    await gate.admit(admission([{ variantId, quantity: 2 }]));
    await redisOf(app).del(`inv:gate:${variantId}`);

    await gate.settle({ levels: [{ variantId, available: 2, version: 1 }] });

    expect(await stateOf(variantId)).toEqual({ avail: 2, version: 1, pending: 2 });
  });

  it('names every variant it has no level for, and takes no place', async () => {
    const [known, lost, alsoLost] = [await stocked(5), testId(), testId()];

    const answer = await gate.admit(
      admission([known, lost, alsoLost].map((variantId) => ({ variantId, quantity: 1 }))),
    );

    expect(answer).toEqual({ decision: 'UNKNOWN', variantIds: [lost, alsoLost] });
    expect(await stateOf(known)).toMatchObject({ pending: 0 });
  });

  it('keeps what a refresh of known variants says without prolonging or creating a key', async () => {
    const [known, unseen] = [await stocked(5), testId()];
    await redisOf(app).pexpire(`inv:gate:${known}`, 60_000);

    await gate.settle({
      levels: [
        { variantId: known, available: 4, version: 2 },
        { variantId: unseen, available: 4, version: 2 },
      ],
      onlyKnown: true,
    });

    expect(await stateOf(known)).toMatchObject({ avail: 4, version: 2 });
    expect(await redisOf(app).pttl(`inv:gate:${known}`)).toBeLessThanOrEqual(60_000);
    expect(await redisOf(app).exists(`inv:gate:${unseen}`)).toBe(0);
  });
});

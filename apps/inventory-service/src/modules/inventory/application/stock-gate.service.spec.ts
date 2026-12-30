import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { GateAdmission, StockGatePort } from './ports/stock-gate.port';
import type { StockReaderPort } from './ports/stock-reader.port';
import type { StockGateRefusalAudit } from './stock-gate-refusal-audit';
import { StockGateService } from './stock-gate.service';

const ADMISSION: GateAdmission = {
  orderId: '1',
  userId: '2',
  lines: [
    { variantId: '10', quantity: 1 },
    { variantId: '11', quantity: 2 },
  ],
  userLimit: 3,
  holdMs: 15_000,
};
const LEVEL = { variantId: '10', available: 4, version: 7 };
const REDIS_DOWN = new Error('Connection is closed.');

function build(gate: Partial<StockGatePort> = {}, { enabled = true, stamps = [LEVEL] } = {}) {
  const port = {
    admit: vi.fn<StockGatePort['admit']>().mockResolvedValue({ decision: 'ADMITTED' }),
    cancel: vi.fn<StockGatePort['cancel']>().mockResolvedValue(undefined),
    settle: vi.fn<StockGatePort['settle']>().mockResolvedValue(undefined),
    unknownAmong: vi.fn<StockGatePort['unknownAmong']>((variantIds) => Promise.resolve(variantIds)),
    levelsOf: vi.fn<StockGatePort['levelsOf']>().mockResolvedValue([]),
    knownVariants: vi.fn<StockGatePort['knownVariants']>().mockResolvedValue([]),
    ...gate,
  };
  const stampsOf = vi.fn<StockReaderPort['stampsOf']>().mockResolvedValue(stamps);
  const check = vi.fn<StockGateRefusalAudit['check']>().mockResolvedValue(undefined);
  const metrics = fakeMetricsPort();
  const warn = vi.fn();
  const service = new StockGateService(
    port,
    { stampsOf, availableOf: vi.fn(), agedStampsOf: vi.fn() },
    { check } as unknown as StockGateRefusalAudit,
    metrics,
    fakeConfigService({ 'inventory.stockGate.enabled': enabled }),
    fakePinoLogger({ warn }),
  );
  return { service, port, stampsOf, check, metrics, warn };
}

describe('StockGateService', () => {
  it('passes a decision on, naming the variants only when they are sold out', async () => {
    const soldOut = build({
      admit: () => Promise.resolve({ decision: 'SOLD_OUT', short: [{ variantId: '11', placed: 0 }] }),
    });

    await expect(build().service.admit(ADMISSION)).resolves.toEqual({ decision: 'ADMITTED', soldOut: [] });
    await expect(soldOut.service.admit(ADMISSION)).resolves.toEqual({ decision: 'SOLD_OUT', soldOut: ['11'] });
    expect(soldOut.stampsOf).not.toHaveBeenCalled();
  });

  it('hands a refusal to the audit only when asked, and answers without waiting for it', async () => {
    const short = [{ variantId: '10', placed: 0 }];
    const { service, check } = build({ admit: () => Promise.resolve({ decision: 'SOLD_OUT', short }) });
    const admitted = build();
    check.mockReturnValue(new Promise(() => undefined));

    await service.admit(ADMISSION);
    await admitted.service.admit(ADMISSION, true);
    expect([check.mock.calls, admitted.check.mock.calls]).toEqual([[], []]);

    await expect(service.admit(ADMISSION, true)).resolves.toEqual({ decision: 'SOLD_OUT', soldOut: ['10'] });
    expect(check).toHaveBeenCalledExactlyOnceWith(ADMISSION, short);
  });

  it('loads the levels the gate lacks, marks the variants with no stock row, and asks again', async () => {
    const admit = vi
      .fn()
      .mockResolvedValueOnce({ decision: 'UNKNOWN', variantIds: ['10', '11'] })
      .mockResolvedValueOnce({ decision: 'ADMITTED' });
    const { service, port, stampsOf } = build({ admit });

    await expect(service.admit(ADMISSION)).resolves.toEqual({ decision: 'ADMITTED', soldOut: [] });

    expect(stampsOf).toHaveBeenCalledExactlyOnceWith(['10', '11']);
    expect(port.settle).toHaveBeenCalledExactlyOnceWith({ levels: [LEVEL], absent: ['11'] });
  });

  it('shares one load among the checkouts that miss together, and skips one that came late', async () => {
    let known = false;
    const { service, stampsOf } = build({
      admit: () =>
        Promise.resolve(known ? { decision: 'ADMITTED' as const } : { decision: 'UNKNOWN', variantIds: ['10'] }),
      settle: () => {
        known = true;
        return Promise.resolve();
      },
      unknownAmong: (variantIds) => Promise.resolve(known ? [] : variantIds),
    });

    await Promise.all(Array.from({ length: 20 }, () => service.admit(ADMISSION)));

    expect(stampsOf).toHaveBeenCalledOnce();
  });

  it('takes no place after a load so slow that the checkout has moved on', async () => {
    const admit = vi.fn<StockGatePort['admit']>().mockResolvedValue({ decision: 'UNKNOWN', variantIds: ['10'] });
    const { service, stampsOf } = build({ admit });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    stampsOf.mockImplementation(() => {
      clock.mockReturnValue(301);
      return Promise.resolve([LEVEL]);
    });

    await expect(service.admit(ADMISSION)).resolves.toEqual({ decision: 'UNAVAILABLE', soldOut: [] });
    clock.mockRestore();

    expect(admit).toHaveBeenCalledOnce();
  });

  it('answers UNAVAILABLE rather than fail when Redis or the load does, or a level will not stick', async () => {
    const unknown = () => Promise.resolve({ decision: 'UNKNOWN' as const, variantIds: ['10'] });
    const redisDown = build({ admit: () => Promise.reject(REDIS_DOWN) });
    const noDatabase = build({ admit: unknown });
    noDatabase.stampsOf.mockRejectedValue(new Error('connection terminated'));
    const forgetful = build({ admit: unknown });

    const answers = await Promise.all(
      [redisDown, noDatabase, forgetful].map(({ service }) => service.admit(ADMISSION)),
    );

    expect(answers).toEqual(Array.from({ length: 3 }, () => ({ decision: 'UNAVAILABLE', soldOut: [] })));
    expect(redisDown.warn).toHaveBeenCalledOnce();
  });

  it.each(['settle', 'cancel'] as const)('counts a failed %s and carries on', async (op) => {
    const { service, metrics, warn } = build({ [op]: () => Promise.reject(REDIS_DOWN) });

    await expect(op === 'settle' ? service.settle([LEVEL], '1') : service.cancel('1')).resolves.toBeUndefined();

    expect(metrics.recordStockGateWriteFailure).toHaveBeenCalledExactlyOnceWith(op);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('refreshes one variant from the database after an operator changed it', async () => {
    const { service, port, stampsOf } = build();

    await service.refresh(['10']);

    expect(stampsOf).toHaveBeenCalledWith(['10']);
    expect(port.settle).toHaveBeenCalledWith({ levels: [LEVEL] });
  });

  it('counts a refresh whose read failed as a lost settle', async () => {
    const { service, stampsOf, metrics } = build();
    stampsOf.mockRejectedValue(new Error('connection terminated'));

    await expect(service.refresh(['10'])).resolves.toBeUndefined();

    expect(metrics.recordStockGateWriteFailure).toHaveBeenCalledExactlyOnceWith('settle');
  });

  it('reconciles every known variant in batches, without prolonging any', async () => {
    const variantIds = Array.from({ length: 501 }, (_, i) => String(i));
    const { service, port, stampsOf } = build({ knownVariants: () => Promise.resolve(variantIds) });

    await expect(service.reconcile()).resolves.toBe(501);

    expect(stampsOf.mock.calls.map(([batch]) => batch.length)).toEqual([500, 1]);
    expect(port.settle).toHaveBeenCalledTimes(2);
    expect(port.settle).toHaveBeenCalledWith({ levels: [LEVEL], onlyKnown: true });
  });

  it('counts a reconcile that failed and lets the scheduler log it', async () => {
    const { service, metrics } = build({ knownVariants: () => Promise.reject(REDIS_DOWN) });

    await expect(service.reconcile()).rejects.toBe(REDIS_DOWN);

    expect(metrics.recordStockGateWriteFailure).toHaveBeenCalledExactlyOnceWith('reconcile');
  });

  it('touches neither Redis nor the database when switched off', async () => {
    const { service, port, stampsOf } = build({}, { enabled: false });

    await expect(service.admit(ADMISSION)).resolves.toEqual({ decision: 'UNAVAILABLE', soldOut: [] });
    await service.settle([LEVEL], '1');
    await service.cancel('1');
    await service.refresh(['10']);
    await expect(service.reconcile()).resolves.toBe(0);

    for (const method of Object.values(port)) expect(method).not.toHaveBeenCalled();
    expect(stampsOf).not.toHaveBeenCalled();
  });
});

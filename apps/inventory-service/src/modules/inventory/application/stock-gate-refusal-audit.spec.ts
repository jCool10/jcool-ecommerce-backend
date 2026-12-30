import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { GateAdmission, ShortVariant, StockGatePort } from './ports/stock-gate.port';
import type { StockReaderPort } from './ports/stock-reader.port';
import type { StockStamp } from './ports/stock-repository.port';
import { StockGateRefusalAudit } from './stock-gate-refusal-audit';

type AgedStamp = StockStamp & { ageMs: number };

const ADMISSION: GateAdmission = {
  orderId: '1',
  userId: '2',
  lines: [
    { variantId: '10', quantity: 1 },
    { variantId: '11', quantity: 1 },
  ],
  userLimit: 3,
  holdMs: 15_000,
};
const SHORT_10: ShortVariant[] = [{ variantId: '10', placed: 0 }];
const JUST_NOW = 5;
const LONG_AGO = 60_000;

const row = (available: number, version: number, ageMs: number, variantId = '10'): AgedStamp => ({
  variantId,
  available,
  version,
  ageMs,
});
const copy = (available: number, version: number, variantId = '10'): StockStamp => ({ variantId, available, version });

function build({ rows = [], copies = [], enabled = true }: Fixture = {}) {
  const agedStampsOf = vi.fn<StockReaderPort['agedStampsOf']>().mockResolvedValue(rows);
  const levelsOf = vi.fn<StockGatePort['levelsOf']>().mockResolvedValue(copies);
  const metrics = fakeMetricsPort();
  const audit = new StockGateRefusalAudit(
    { levelsOf } as unknown as StockGatePort,
    { agedStampsOf } as unknown as StockReaderPort,
    metrics,
    fakeConfigService({ 'inventory.stockGate.enabled': enabled }),
    fakePinoLogger(),
  );
  const run = async (short = SHORT_10) => {
    const checked = audit.check(ADMISSION, short);
    await vi.runAllTimersAsync();
    await checked;
  };
  return { audit, run, agedStampsOf, levelsOf, counted: metrics.recordStockGateRefusalCheck };
}

interface Fixture {
  rows?: AgedStamp[];
  copies?: StockStamp[];
  enabled?: boolean;
}

describe('StockGateRefusalAudit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each<[string, string, ShortVariant[], Fixture]>([
    ['the stock is gone', 'right', SHORT_10, { rows: [row(0, 7, LONG_AGO)] }],
    ['the variant has no stock row', 'right', SHORT_10, {}],
    [
      'the units left are promised to orders ahead of it',
      'right',
      [{ variantId: '10', placed: 2 }],
      { rows: [row(2, 7, LONG_AGO)] },
    ],
    [
      'the unit was on its way to the gate, which hears of it a moment later',
      'right',
      SHORT_10,
      { rows: [row(1, 8, JUST_NOW)], copies: [copy(1, 8)] },
    ],
    [
      'the gate never heard of a unit that had just come back',
      'wrong',
      SHORT_10,
      { rows: [row(1, 8, JUST_NOW)], copies: [copy(0, 7)] },
    ],
    [
      'the units had been there for a while, even if the gate has caught up since',
      'wrong',
      SHORT_10,
      { rows: [row(1, 8, LONG_AGO)], copies: [copy(0, 9)] },
    ],
    [
      'the units were changed by hand under the same version',
      'wrong',
      SHORT_10,
      { rows: [row(1, 7, JUST_NOW)], copies: [copy(0, 7)] },
    ],
    [
      'a later write hid whether the gate ever heard',
      'unknown',
      SHORT_10,
      { rows: [row(1, 8, JUST_NOW)], copies: [copy(0, 9)] },
    ],
    [
      'only one of its two short lines was really short',
      'right',
      [...SHORT_10, { variantId: '11', placed: 0 }],
      { rows: [row(1, 8, LONG_AGO), row(0, 3, LONG_AGO, '11')] },
    ],
    [
      'both its short lines had units, one for a while and one the gate never heard of',
      'wrong',
      [...SHORT_10, { variantId: '11', placed: 0 }],
      { rows: [row(1, 8, LONG_AGO), row(1, 3, JUST_NOW, '11')], copies: [copy(0, 2, '11')] },
    ],
  ])('when %s, the refusal was %s', async (_case, verdict, short, fixture) => {
    const { run, counted } = build(fixture);

    await run(short);

    expect(counted).toHaveBeenCalledExactlyOnceWith(verdict);
  });

  it('does not blame the gate for units written while its own read was waiting for a connection', async () => {
    const { audit, agedStampsOf, counted } = build({ copies: [copy(1, 8)] });
    agedStampsOf.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([row(1, 8, 900)]), 1_000)));

    const checked = audit.check(ADMISSION, SHORT_10);
    await vi.runAllTimersAsync();
    await checked;

    expect(counted).toHaveBeenCalledExactlyOnceWith('right');
  });

  it('counts a check that could not read the database or the gate as unknown', async () => {
    const noDatabase = build();
    noDatabase.agedStampsOf.mockRejectedValue(new Error('connection terminated'));
    const noRedis = build({ rows: [row(1, 8, JUST_NOW)] });
    noRedis.levelsOf.mockRejectedValue(new Error('Connection is closed.'));

    for (const { run, counted } of [noDatabase, noRedis]) {
      await run();
      expect(counted).toHaveBeenCalledExactlyOnceWith('unknown');
    }
  });

  it('runs three checks at once, counts the rest as skipped, and takes new ones once those end', async () => {
    const { audit, agedStampsOf, counted } = build();
    const checks = Array.from({ length: 5 }, () => audit.check(ADMISSION, SHORT_10));

    expect(agedStampsOf).toHaveBeenCalledTimes(3);
    expect(counted.mock.calls).toEqual([['skipped'], ['skipped']]);

    await Promise.all(checks);
    await audit.check(ADMISSION, SHORT_10);
    expect(agedStampsOf).toHaveBeenCalledTimes(4);
  });

  it('creates every series at boot, and none with the gate off', () => {
    const on = build();
    const off = build({ enabled: false });

    on.audit.onModuleInit();
    off.audit.onModuleInit();

    expect(on.counted.mock.calls).toEqual([
      ['right', 0],
      ['wrong', 0],
      ['unknown', 0],
      ['skipped', 0],
    ]);
    expect(off.counted).not.toHaveBeenCalled();
  });
});

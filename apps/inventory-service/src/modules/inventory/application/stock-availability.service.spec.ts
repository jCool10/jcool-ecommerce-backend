import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { describe, expect, it, vi } from 'vitest';
import type { StockReaderPort } from './ports/stock-reader.port';
import { StockAvailabilityService } from './stock-availability.service';

function build(available: Record<string, number>, lowThreshold = 5) {
  const availableOf = vi.fn<StockReaderPort['availableOf']>(() => Promise.resolve(new Map(Object.entries(available))));
  const config = fakeConfigService({ 'inventory.lowStockThreshold': lowThreshold });
  return {
    service: new StockAvailabilityService({ availableOf, stampsOf: vi.fn(), agedStampsOf: vi.fn() }, config),
    availableOf,
  };
}

describe('StockAvailabilityService', () => {
  it('grades what is left for sale against the threshold', async () => {
    const { service } = build({ a: 6, b: 5, c: 1, d: 0 });

    await expect(service.levelsOf(['a', 'b', 'c', 'd'])).resolves.toEqual(
      new Map([
        ['a', 'IN_STOCK'],
        ['b', 'LOW_STOCK'],
        ['c', 'LOW_STOCK'],
        ['d', 'OUT_OF_STOCK'],
      ]),
    );
  });

  it('answers a variant that never had stock as out of stock', async () => {
    const { service } = build({});

    await expect(service.levelsOf(['a'])).resolves.toEqual(new Map([['a', 'OUT_OF_STOCK']]));
  });

  it('never says low with a threshold of 0', async () => {
    const { service } = build({ a: 1, b: 0 }, 0);

    await expect(service.levelsOf(['a', 'b'])).resolves.toEqual(
      new Map([
        ['a', 'IN_STOCK'],
        ['b', 'OUT_OF_STOCK'],
      ]),
    );
  });

  it('reads the whole batch at once', async () => {
    const { service, availableOf } = build({ a: 1, b: 1 });

    await service.levelsOf(['a', 'b']);

    expect(availableOf.mock.calls).toEqual([[['a', 'b']]]);
  });
});

import {
  LocalCacheFactory,
  SwrCacheService,
  type CacheRead,
  type CacheService,
  type SingleFlightLock,
} from '@shared/cache';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CachingStockAvailabilityAdapter } from './caching-stock-availability.adapter';
import {
  InventoryServiceRejection,
  STOCK_AVAILABILITY_BREAKER,
  type StockAvailabilityHttpClient,
} from './stock-availability.http-client';

const NOW = new Date('2026-08-12T09:41:00.000Z');
const TIMEOUT_MS = 500;
const MAX_IN_FLIGHT = 8;

function build() {
  const config = fakeConfigService({
    'cache.l1Enabled': true,
    'cache.l1MaxEntries': 10,
    // The catalog's: any of these reaching a stock level would keep it on show for far too long.
    'cache.softTtlMs': 60_000,
    'cache.staleWindowMs': 30_000,
    'cache.jitterMs': 10_000,
    'cache.leaseMs': 5_000,
    'cache.waitMs': 500,
    'inventoryService.timeoutMs': TIMEOUT_MS,
    'resilience.loadShedding': { maxInFlight: MAX_IN_FLIGHT, retryAfterSec: 1 },
  });
  const redis = new Map<string, unknown>();
  const cache = {
    read: vi.fn((key: string): Promise<CacheRead<unknown>> =>
      Promise.resolve(redis.has(key) ? { status: 'hit', value: redis.get(key) } : { status: 'miss' }),
    ),
    writeMs: vi.fn((key: string, value: unknown, _ttlMs: number) => {
      redis.set(key, JSON.parse(JSON.stringify(value)));
      return Promise.resolve(true);
    }),
  };
  const lock = {
    acquire: vi.fn((_key: string, _leaseMs: number) => Promise.resolve({ status: 'acquired', token: 't' })),
    isHeld: vi.fn().mockResolvedValue(false),
    release: vi.fn().mockResolvedValue(undefined),
  };
  const metrics = fakeMetricsPort();
  const warn = vi.fn();
  const error = vi.fn();
  const fetchLevels = vi.fn<StockAvailabilityHttpClient['fetchLevels']>((ids) =>
    Promise.resolve(new Map(ids.map((id) => [id, 'IN_STOCK' as const]))),
  );
  const replica = () => {
    const localCaches = new LocalCacheFactory(config);
    const swr = new SwrCacheService(
      cache as unknown as CacheService,
      lock as unknown as SingleFlightLock,
      metrics,
      config,
      fakePinoLogger(),
      localCaches,
    );
    return new CachingStockAvailabilityAdapter(
      { fetchLevels } as unknown as StockAvailabilityHttpClient,
      swr,
      localCaches,
      metrics,
      config,
      fakePinoLogger({ warn, error }),
    );
  };
  return { replica, adapter: replica(), cache, lock, metrics, warn, error, fetchLevels };
}

describe('CachingStockAvailabilityAdapter', () => {
  let ctx: ReturnType<typeof build>;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    ctx = build();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a level for one second, with nothing served past it', async () => {
    await ctx.adapter.levelsOf(['1']);
    const [, , ttlMs] = ctx.cache.writeMs.mock.calls[0];
    expect(ttlMs).toBe(1_000);

    vi.advanceTimersByTime(999);
    await ctx.adapter.levelsOf(['1']);
    expect(ctx.fetchLevels).toHaveBeenCalledTimes(1);

    ctx.cache.read.mockResolvedValue({ status: 'miss' });
    vi.advanceTimersByTime(1);
    await ctx.adapter.levelsOf(['1']);
    expect(ctx.fetchLevels).toHaveBeenCalledTimes(2);
  });

  it('dates a reading from before the question, on every replica that shares it', async () => {
    ctx.fetchLevels.mockImplementationOnce((ids) => {
      vi.advanceTimersByTime(300);
      return Promise.resolve(new Map(ids.map((id) => [id, 'LOW_STOCK' as const])));
    });

    const first = await ctx.adapter.levelsOf(['1']);
    const other = await ctx.replica().levelsOf(['1']);

    expect(first).toEqual({ asOf: NOW, levels: new Map([['1', 'LOW_STOCK']]) });
    expect(other).toEqual(first);
    expect(ctx.fetchLevels).toHaveBeenCalledTimes(1);
  });

  it('shares one entry between the same variants in another order', async () => {
    await ctx.adapter.levelsOf(['1', '2']);
    await ctx.adapter.levelsOf(['2', '1']);
    await ctx.adapter.levelsOf(['2']);

    expect(ctx.fetchLevels).toHaveBeenCalledTimes(2);
  });

  it('gives the rebuild lock longer than the call it covers', async () => {
    await ctx.adapter.levelsOf(['1']);

    const [, leaseMs] = ctx.lock.acquire.mock.calls[0];
    expect(leaseMs).toBeGreaterThan(TIMEOUT_MS);
  });

  it('answers UNKNOWN when the service cannot be asked, and stores none of it', async () => {
    ctx.fetchLevels.mockRejectedValueOnce(new Error('connection refused'));

    await expect(ctx.adapter.levelsOf(['1', '2'])).resolves.toEqual({
      asOf: NOW,
      levels: new Map([
        ['1', 'UNKNOWN'],
        ['2', 'UNKNOWN'],
      ]),
    });

    expect(ctx.cache.writeMs).not.toHaveBeenCalled();
    expect(ctx.metrics.recordBreakerCall).toHaveBeenCalledWith(STOCK_AVAILABILITY_BREAKER, 'fallback');
    await expect(ctx.adapter.levelsOf(['1', '2'])).resolves.toMatchObject({
      levels: new Map([
        ['1', 'IN_STOCK'],
        ['2', 'IN_STOCK'],
      ]),
    });
  });

  it('logs an outage as a warning and a refused request as an error, sampled', async () => {
    ctx.fetchLevels.mockRejectedValue(new Error('connection refused'));
    await ctx.adapter.levelsOf(['1']);
    await ctx.adapter.levelsOf(['1']);
    expect([ctx.warn.mock.calls.length, ctx.error.mock.calls.length]).toEqual([1, 0]);

    ctx.fetchLevels.mockRejectedValue(new InventoryServiceRejection(401));
    await ctx.adapter.levelsOf(['1']);
    expect([ctx.warn.mock.calls.length, ctx.error.mock.calls.length]).toEqual([1, 1]);
  });

  it('holds at most half the request slots on a service that does not answer', async () => {
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    ctx.fetchLevels.mockImplementation(async (ids) => {
      await answered;
      return new Map(ids.map((id) => [id, 'IN_STOCK' as const]));
    });
    const waiting = Array.from({ length: MAX_IN_FLIGHT / 2 }, (_, i) => ctx.adapter.levelsOf([String(i)]));
    await vi.advanceTimersByTimeAsync(0);

    await expect(ctx.adapter.levelsOf(['99'])).resolves.toMatchObject({ levels: new Map([['99', 'UNKNOWN']]) });
    expect(ctx.metrics.recordBreakerCall).toHaveBeenCalledWith(STOCK_AVAILABILITY_BREAKER, 'fallback');

    answer();
    await Promise.all(waiting);
    await expect(ctx.adapter.levelsOf(['99'])).resolves.toMatchObject({ levels: new Map([['99', 'IN_STOCK']]) });
  });

  it('answers a crowd on one product from a single call, however far past the limit', async () => {
    ctx.fetchLevels.mockImplementation(async (ids) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Map(ids.map((id) => [id, 'IN_STOCK' as const]));
    });

    const crowd = Array.from({ length: 48 }, () => ctx.adapter.levelsOf(['1']));
    await vi.advanceTimersByTimeAsync(20);
    const levels = (await Promise.all(crowd)).map((reading) => reading.levels.get('1'));

    expect(levels).toEqual(Array(48).fill('IN_STOCK'));
    expect(ctx.fetchLevels).toHaveBeenCalledTimes(1);
  });

  it('still asks about another product while a crowd waits on one', async () => {
    ctx.fetchLevels.mockImplementation((ids) =>
      ids[0] === '1' ? new Promise(() => {}) : Promise.resolve(new Map(ids.map((id) => [id, 'IN_STOCK' as const]))),
    );
    for (let i = 0; i < MAX_IN_FLIGHT; i += 1) void ctx.adapter.levelsOf(['1']);
    await vi.advanceTimersByTimeAsync(0);

    await expect(ctx.adapter.levelsOf(['2'])).resolves.toMatchObject({ levels: new Map([['2', 'IN_STOCK']]) });
  });

  it('gives half the request slots back when a crowd waits on a product that does not answer', async () => {
    ctx.fetchLevels.mockReturnValue(new Promise(() => {}));
    const answered: (string | undefined)[] = [];
    for (let i = 0; i < MAX_IN_FLIGHT; i += 1) {
      void ctx.adapter.levelsOf(['1']).then(({ levels }) => answered.push(levels.get('1')));
    }

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS / 2);

    expect(answered).toEqual(Array(MAX_IN_FLIGHT / 2).fill('UNKNOWN'));
  });

  it('counts under its own cache name', async () => {
    await ctx.adapter.levelsOf(['1']);
    await ctx.adapter.levelsOf(['1']);

    const caches = new Set(ctx.metrics.recordCacheOperation.mock.calls.map(([cache]) => cache));
    expect([...caches]).toEqual(['availability']);
    expect(ctx.metrics.recordCacheOperation).toHaveBeenLastCalledWith('availability', 'hit_local');
  });
});

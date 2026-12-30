import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { CacheName } from '@jcool/metrics-port';
import { fakeMetricsPort, type FakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CacheService } from './cache.service';
import { LocalCacheFactory } from './local-cache.factory';
import { LocalCacheStore } from './local-cache.store';
import type { SingleFlightLock } from './single-flight.lock';
import { CacheRegionBusyError } from './source-wait-limiter';
import { SwrCacheService, type CacheRegion } from './swr-cache.service';
import { makeEnvelope, type CacheEnvelope, type TtlPolicy } from './ttl-policy';

// Short windows: the wait path polls for real, so a 500ms production budget would be 500ms of test.
const POLICY: TtlPolicy = { softTtlMs: 60_000, staleWindowMs: 30_000, jitterMs: 0, leaseMs: 5_000, waitMs: 80 };

const CONFIG_VALUES: Record<string, number | boolean> = {
  'cache.l1MaxEntries': 10,
  'cache.softTtlMs': 1_000,
  'cache.staleWindowMs': 2_000,
  'cache.jitterMs': 3_000,
  'cache.leaseMs': 4_000,
  'cache.waitMs': 5_000,
};

function build({ l1Enabled = false } = {}) {
  const config = fakeConfigService({ ...CONFIG_VALUES, 'cache.l1Enabled': l1Enabled });
  const cache = { read: vi.fn(), write: vi.fn(), writeMs: vi.fn().mockResolvedValue(true) };
  const lock = {
    acquire: vi.fn(),
    isHeld: vi.fn().mockResolvedValue(true),
    release: vi.fn().mockResolvedValue(undefined),
  };
  const metrics = fakeMetricsPort();
  const swr = new SwrCacheService(
    cache as unknown as CacheService,
    lock as unknown as SingleFlightLock,
    metrics,
    config,
    fakePinoLogger(),
    new LocalCacheFactory(config),
  );
  return { swr, cache, lock, metrics };
}

function opsOf(metrics: FakeMetricsPort, cache: CacheName = 'catalog'): string[] {
  return metrics.recordCacheOperation.mock.calls.filter(([name]) => name === cache).map(([, result]) => result);
}

function flushBackgroundWork(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

const staleEnvelope = <T>(data: T) => makeEnvelope(data, POLICY, Date.now() - POLICY.softTtlMs - 1);

describe('SwrCacheService', () => {
  let ctx: ReturnType<typeof build>;

  beforeEach(() => {
    ctx = build();
  });

  describe('fresh hit', () => {
    it('serves the cached value without touching the lock or the source', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'hit', value: makeEnvelope({ id: 'p1' }, POLICY) });
      const rebuild = vi.fn();

      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1' });
      expect(rebuild).not.toHaveBeenCalled();
      expect(ctx.lock.acquire).not.toHaveBeenCalled();
      expect(opsOf(ctx.metrics)).toEqual(['hit_fresh']);
    });
  });

  describe('local cache', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const read = (swr: SwrCacheService, rebuild = vi.fn()) => swr.readThroughSwr('k', rebuild, { policy: POLICY });

    it('answers from memory until the entry it read from Redis stops being fresh', async () => {
      vi.useFakeTimers();
      ctx = build({ l1Enabled: true });
      ctx.lock.acquire.mockResolvedValue({ status: 'held' });
      const remainingMs = 10_000;
      const envelope = { data: { id: 'p1' }, freshUntil: Date.now() + remainingMs };
      ctx.cache.read.mockResolvedValue({ status: 'hit', value: envelope });

      await read(ctx.swr);
      vi.advanceTimersByTime(remainingMs - 1);
      await expect(read(ctx.swr)).resolves.toEqual({ id: 'p1' });
      expect(ctx.cache.read).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      await expect(read(ctx.swr)).resolves.toEqual({ id: 'p1' });
      expect(ctx.cache.read).toHaveBeenCalledTimes(2);
      expect(opsOf(ctx.metrics)).toEqual(['hit_fresh', 'hit_local', 'hit_stale']);
    });

    it('answers from memory after its own rebuild, even one Redis refused to store', async () => {
      ctx = build({ l1Enabled: true });
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.cache.writeMs.mockResolvedValue(false);
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      const rebuild = vi.fn().mockResolvedValue({ id: 'p1' });

      await read(ctx.swr, rebuild);
      await expect(read(ctx.swr, rebuild)).resolves.toEqual({ id: 'p1' });

      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(opsOf(ctx.metrics).at(-1)).toBe('hit_local');
    });

    it('weighs an entry through its codec', async () => {
      ctx = build({ l1Enabled: true });
      ctx.cache.read.mockResolvedValue({ status: 'hit', value: makeEnvelope({ id: 'p1' }, POLICY) });
      const codec = { encode: (v: unknown) => v, decode: (v: unknown) => v, weigh: () => 11 };

      await ctx.swr.readThroughSwr('k', vi.fn(), { policy: POLICY, codec });
      await ctx.swr.readThroughSwr('k', vi.fn(), { policy: POLICY, codec });

      // Above the limit of 10, so it was never kept.
      expect(opsOf(ctx.metrics)).toEqual(['hit_fresh', 'hit_fresh']);
    });

    it('keeps another cache in its own store and under its own label', async () => {
      ctx = build({ l1Enabled: true });
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      const region = { name: 'availability' as const, local: new LocalCacheStore<CacheEnvelope<unknown>>(1) };
      const readRegion = (key: string) =>
        ctx.swr.readThroughSwr(key, () => Promise.resolve({ key }), { policy: POLICY, region });

      await read(ctx.swr, vi.fn().mockResolvedValue({ id: 'p1' }));
      await readRegion('a');
      await readRegion('b');
      await readRegion('b');

      // Its limit of 1 pushed out `a`, and nothing of the catalog's.
      expect(region.local.get('a')).toBeUndefined();
      await expect(read(ctx.swr)).resolves.toEqual({ id: 'p1' });
      expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_acquired', 'rebuild', 'hit_local']);
      expect(opsOf(ctx.metrics, 'availability').at(-1)).toBe('hit_local');
      expect(ctx.metrics.observeCacheRebuild.mock.calls.map(([name]) => name)).toEqual([
        'catalog',
        'availability',
        'availability',
      ]);
    });

    it('answers a key it holds without asking Redis, reachable or not', async () => {
      ctx = build({ l1Enabled: true });
      ctx.cache.read
        .mockResolvedValueOnce({ status: 'hit', value: makeEnvelope({ id: 'p1' }, POLICY) })
        .mockResolvedValue({ status: 'error' });

      await read(ctx.swr);

      await expect(read(ctx.swr)).resolves.toEqual({ id: 'p1' });
    });
  });

  describe('stale hit', () => {
    it('answers from the stale value immediately and refreshes behind it', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'hit', value: staleEnvelope({ id: 'p1' }) });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      // Only resolved after the read has already answered: a caller that waited would deadlock here.
      let finishRebuild!: (value: { id: string }) => void;
      const pending = new Promise<{ id: string }>((resolve) => {
        finishRebuild = resolve;
      });
      const rebuild = vi.fn(() => pending);

      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1' });

      finishRebuild({ id: 'p1-new' });
      await flushBackgroundWork();
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(ctx.cache.writeMs).toHaveBeenCalledWith('k', expect.objectContaining({ data: { id: 'p1-new' } }), 90_000);
      expect(ctx.lock.release).toHaveBeenCalledWith('k:lock', 't');
    });

    it('keeps serving stale when the background refresh fails', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'hit', value: staleEnvelope({ id: 'p1' }) });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      const rebuild = vi.fn().mockRejectedValue(new Error('postgres down'));

      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1' });
      await flushBackgroundWork();

      expect(ctx.cache.writeMs).not.toHaveBeenCalled();
      expect(ctx.lock.release).toHaveBeenCalledWith('k:lock', 't');
    });
  });

  describe('miss', () => {
    it('rebuilds under the lock, stores an envelope and reports the rebuild duration', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      const rebuild = vi.fn().mockResolvedValue({ id: 'p1' });

      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1' });
      expect(ctx.cache.writeMs).toHaveBeenCalledWith('k', expect.objectContaining({ data: { id: 'p1' } }), 90_000);
      expect(ctx.metrics.observeCacheRebuild).toHaveBeenCalledTimes(1);
      expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_acquired', 'rebuild']);
    });

    it('skips the rebuild when a previous holder filled the key after the read', async () => {
      ctx.cache.read
        .mockResolvedValueOnce({ status: 'miss' })
        .mockResolvedValue({ status: 'hit', value: makeEnvelope({ id: 'p1' }, POLICY) });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      const rebuild = vi.fn();

      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1' });
      expect(rebuild).not.toHaveBeenCalled();
      expect(ctx.lock.release).toHaveBeenCalledWith('k:lock', 't');
      expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_acquired']);
    });

    // Otherwise the key stays wedged for a full lease.
    it('releases the lock even when the rebuild throws', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });

      await expect(
        ctx.swr.readThroughSwr('k', () => Promise.reject(new Error('boom')), { policy: POLICY }),
      ).rejects.toThrow('boom');
      expect(ctx.lock.release).toHaveBeenCalledWith('k:lock', 't');
    });

    // A holder that stores nothing (an absent value, a rebuild that threw, a refused write) used to
    // pin every waiter for the whole budget before they each queried the source anyway.
    it('takes the value of a holder that stored it and let go between the two checks of a waiter', async () => {
      let stored = false;
      ctx.cache.read.mockImplementation(() =>
        Promise.resolve(stored ? { status: 'hit', value: makeEnvelope('v', POLICY) } : { status: 'miss' }),
      );
      ctx.lock.acquire.mockResolvedValue({ status: 'held' });
      ctx.lock.isHeld.mockImplementation(() => {
        stored = true;
        return Promise.resolve(false);
      });
      const rebuild = vi.fn();

      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toBe('v');
      expect(rebuild).not.toHaveBeenCalled();
      expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_wait']);
    });

    it('stops waiting the moment the holder lets the lock go without storing a value', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'held' });
      ctx.lock.isHeld.mockResolvedValue(false);
      const rebuild = vi.fn().mockResolvedValue({ id: 'p1' });

      const startedAt = Date.now();
      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1' });

      expect(Date.now() - startedAt).toBeLessThan(POLICY.waitMs);
      expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_wait', 'lock_timeout']);
    });
  });

  // Exactly one outcome per lookup: the fall-through replaces the miss, it does not follow it.
  it('falls through to the source with one outcome when Redis cannot answer', async () => {
    const readFails = build();
    readFails.cache.read.mockResolvedValue({ status: 'error' });
    const lockFails = build();
    lockFails.cache.read.mockResolvedValue({ status: 'miss' });
    lockFails.lock.acquire.mockResolvedValue({ status: 'error' });
    const rebuild = () => Promise.resolve({ id: 'p1' });

    await expect(readFails.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1' });
    await expect(lockFails.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1' });

    expect(readFails.lock.acquire).not.toHaveBeenCalled();
    expect(opsOf(readFails.metrics)).toEqual(['error_fallthrough']);
    expect(opsOf(lockFails.metrics)).toEqual(['error_fallthrough']);
  });

  describe('read-through without Redis', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it('shares one source read per key between lookups that arrive while it runs', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'error' });
      const pending = deferred<{ id: string }>();
      const rebuild = vi.fn(() => pending.promise);
      const other = vi.fn().mockResolvedValue({ id: 'p2' });

      const lookups = [
        ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY }),
        ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY }),
        ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY }),
        ctx.swr.readThroughSwr('k2', other, { policy: POLICY }),
      ];
      await flushBackgroundWork();
      pending.resolve({ id: 'p1' });

      await expect(Promise.all(lookups)).resolves.toEqual([{ id: 'p1' }, { id: 'p1' }, { id: 'p1' }, { id: 'p2' }]);
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(other).toHaveBeenCalledTimes(1);
      expect(opsOf(ctx.metrics)).toEqual(Array(4).fill('error_fallthrough'));
    });

    it('reads the source again once the shared read has settled', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'error' });
      const rebuild = vi.fn().mockResolvedValueOnce({ id: 'v1' }).mockResolvedValueOnce({ id: 'v2' });

      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'v1' });
      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'v2' });
      expect(rebuild).toHaveBeenCalledTimes(2);
    });

    it('hands a failed shared read to every lookup waiting on it and keeps none of it', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'error' });
      const pending = deferred<{ id: string }>();
      const rebuild = vi.fn(() => pending.promise);

      const lookups = [
        ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY }),
        ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY }),
      ];
      await flushBackgroundWork();
      pending.reject(new Error('postgres down'));

      const settled = await Promise.allSettled(lookups);
      expect(settled.map((result) => result.status)).toEqual(['rejected', 'rejected']);
      expect(rebuild).toHaveBeenCalledTimes(1);

      rebuild.mockResolvedValueOnce({ id: 'p1' });
      await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1' });
      expect(rebuild).toHaveBeenCalledTimes(2);
    });

    it('shares the read-through of waiters whose lock holder outlived the wait budget', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'held' });
      const pending = deferred<{ id: string }>();
      const rebuild = vi.fn(() => pending.promise);

      const lookups = [
        ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY }),
        ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY }),
      ];
      // Both waiters past POLICY.waitMs, so both have given up on the holder before the read lands.
      await new Promise((resolve) => setTimeout(resolve, POLICY.waitMs * 2));
      pending.resolve({ id: 'p1' });

      await expect(Promise.all(lookups)).resolves.toEqual([{ id: 'p1' }, { id: 'p1' }]);
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(opsOf(ctx.metrics).filter((op) => op === 'lock_timeout')).toHaveLength(2);
    });

    it('joins a waiter that outlived the wait budget to the rebuild its own process holds', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire
        .mockResolvedValueOnce({ status: 'acquired', token: 't' })
        .mockResolvedValueOnce({ status: 'held' });
      const pending = deferred<{ id: string }>();
      const rebuild = vi.fn(() => pending.promise);

      const holder = ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY });
      const waiter = ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY });
      await new Promise((resolve) => setTimeout(resolve, POLICY.waitMs * 2));
      pending.resolve({ id: 'p1' });

      await expect(Promise.all([holder, waiter])).resolves.toEqual([{ id: 'p1' }, { id: 'p1' }]);
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(opsOf(ctx.metrics)).toContain('lock_timeout');
    });
  });

  describe('a region with a wait limit', () => {
    let region: CacheRegion;
    beforeEach(() => {
      region = { name: 'availability', local: new LocalCacheStore<CacheEnvelope<unknown>>(1), maxWaiting: 1 };
    });
    const read = (key: string, rebuild: () => Promise<unknown>) =>
      ctx.swr.readThroughSwr(key, rebuild, { policy: POLICY, region });

    it.each([
      ['reachable', { status: 'miss' }, 'miss'],
      ['down', { status: 'error' }, 'error_fallthrough'],
    ])('refuses a lookup past it with Redis %s, and takes the next once a slot is free', async (_, answer, outcome) => {
      ctx.cache.read.mockResolvedValue(answer);
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      let finish = (_value: string) => {};
      const first = read('a', () => new Promise<string>((resolve) => (finish = resolve)));
      await flushBackgroundWork();

      const refused = vi.fn();
      await expect(read('b', refused)).rejects.toBeInstanceOf(CacheRegionBusyError);
      expect(refused).not.toHaveBeenCalled();
      expect(opsOf(ctx.metrics, 'availability').filter((op) => op === outcome)).toHaveLength(2);

      finish('a');
      await expect(first).resolves.toBe('a');
      await expect(read('b', () => Promise.resolve('b'))).resolves.toBe('b');
    });

    it('keeps a reader that joined a slow lookup while there is room, and counts it as a miss', async () => {
      region.maxWaiting = 2;
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      const rebuild = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve('slow'), 130)));

      await expect(Promise.all([read('a', rebuild), read('a', rebuild)])).resolves.toEqual(['slow', 'slow']);

      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(opsOf(ctx.metrics, 'availability').filter((op) => op === 'miss')).toHaveLength(2);
    });

    it('fails every reader of a lookup that failed, and looks again for the next', async () => {
      region.maxWaiting = 2;
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      const fails = () => Promise.reject(new Error('source down'));

      const outcomes = await Promise.allSettled([read('a', fails), read('a', fails)]);

      expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
      await expect(read('a', () => Promise.resolve('back'))).resolves.toBe('back');
    });

    it('still answers what is cached while its slots are taken', async () => {
      ctx.cache.read.mockImplementation((key: string) =>
        Promise.resolve(key === 'cached' ? { status: 'hit', value: makeEnvelope('v', POLICY) } : { status: 'miss' }),
      );
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      void read('slow', () => new Promise(() => {}));
      await flushBackgroundWork();

      await expect(read('cached', vi.fn())).resolves.toBe('v');
    });
  });

  it('treats a payload written under an older shape as a miss', async () => {
    ctx.cache.read.mockResolvedValue({ status: 'hit', value: { id: 'p1' } });
    ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
    const rebuild = vi.fn().mockResolvedValue({ id: 'p1-rebuilt' });

    await expect(ctx.swr.readThroughSwr('k', rebuild, { policy: POLICY })).resolves.toEqual({ id: 'p1-rebuilt' });
    expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_acquired', 'rebuild']);
  });

  // An unknown key must not fill the cache with tombstones.
  it('does not store an absent value', async () => {
    ctx.cache.read.mockResolvedValue({ status: 'miss' });
    ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });

    await expect(ctx.swr.readThroughSwr('k', () => Promise.resolve(null), { policy: POLICY })).resolves.toBeNull();

    expect(ctx.cache.writeMs).not.toHaveBeenCalled();
    expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_acquired', 'rebuild']);
  });

  it('reports a store Redis refused', async () => {
    ctx.cache.read.mockResolvedValue({ status: 'miss' });
    ctx.cache.writeMs.mockResolvedValue(false);
    ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });

    await ctx.swr.readThroughSwr('k', () => Promise.resolve({ id: 'p1' }), { policy: POLICY });

    expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_acquired', 'rebuild', 'store_rejected']);
  });

  describe('codec', () => {
    const codec = {
      encode: (value: { id: string }) => ({ wire: value.id }),
      decode: (raw: unknown): { id: string } => {
        const wire = (raw as { wire?: unknown }).wire;
        if (typeof wire !== 'string') {
          throw new TypeError('not a wire payload');
        }
        return { id: wire };
      },
    };

    it('stores the encoded payload and decodes it back for the caller', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      await ctx.swr.readThroughSwr('k', () => Promise.resolve({ id: 'p1' }), { policy: POLICY, codec });
      const [, stored] = ctx.cache.writeMs.mock.calls[0] as [string, { data: unknown }];

      const reader = build();
      reader.cache.read.mockResolvedValue({ status: 'hit', value: stored });

      expect(stored.data).toEqual({ wire: 'p1' });
      await expect(reader.swr.readThroughSwr('k', vi.fn(), { policy: POLICY, codec })).resolves.toEqual({ id: 'p1' });
      expect(opsOf(reader.metrics)).toEqual(['hit_fresh']);
    });

    it('serves the read even when the codec cannot encode what the source returned', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'miss' });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
      const unserializable = {
        encode: () => {
          throw new TypeError('circular structure');
        },
        decode: (raw: unknown) => raw as { id: string },
      };

      const answer = await ctx.swr.readThroughSwr('k', () => Promise.resolve({ id: 'p1' }), {
        policy: POLICY,
        codec: unserializable,
      });

      expect(answer).toEqual({ id: 'p1' });
      expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_acquired', 'rebuild', 'store_rejected']);
    });

    it('rebuilds over an entry the codec rejects', async () => {
      ctx.cache.read.mockResolvedValue({ status: 'hit', value: makeEnvelope({ legacy: 'p1' }, POLICY) });
      ctx.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });

      const answer = await ctx.swr.readThroughSwr('k', () => Promise.resolve({ id: 'p2' }), { policy: POLICY, codec });

      expect(answer).toEqual({ id: 'p2' });
      expect(ctx.cache.writeMs).toHaveBeenCalledWith('k', expect.objectContaining({ data: { wire: 'p2' } }), 90_000);
      expect(opsOf(ctx.metrics)).toEqual(['miss', 'lock_acquired', 'rebuild']);
    });
  });
});

// A background refresh has no request to hang its work off, so the rebuild span is all there is.
describe('SwrCacheService tracing', () => {
  const exporter = new InMemorySpanExporter();
  let provider: BasicTracerProvider;

  beforeAll(() => {
    context.disable();
    trace.disable();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(provider);
  });

  afterAll(async () => {
    await provider.shutdown();
    context.disable();
    trace.disable();
  });

  it('names each rebuild span by key template and by why it rebuilt', async () => {
    const onMiss = build();
    onMiss.cache.read.mockResolvedValue({ status: 'miss' });
    onMiss.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });
    const behindStale = build();
    behindStale.cache.read.mockResolvedValue({ status: 'hit', value: staleEnvelope({ id: 'p1' }) });
    behindStale.lock.acquire.mockResolvedValue({ status: 'acquired', token: 't' });

    await onMiss.swr.readThroughSwr('catalog:v3:product:p1', () => Promise.resolve({ id: 'p1' }), {
      policy: POLICY,
      label: 'catalog.product_detail',
    });
    await behindStale.swr.readThroughSwr('k', () => Promise.resolve({ id: 'p1-new' }), { policy: POLICY });
    await flushBackgroundWork();

    const [missSpan, staleSpan] = exporter.getFinishedSpans().filter((span) => span.name === 'cache.rebuild');
    expect(missSpan.attributes).toMatchObject({
      'cache.key': 'catalog:v3:product:p1',
      'cache.key_template': 'catalog.product_detail',
      'cache.result': 'miss',
      'cache.rebuild_ms': expect.any(Number) as unknown,
    });
    expect(staleSpan.attributes).toMatchObject({ 'cache.result': 'hit_stale' });
    expect(staleSpan.attributes['cache.key_template']).toBeUndefined();
  });
});

import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CacheService } from './cache.service';
import { GenerationTracker } from './generation-tracker';

const TTL_MS = 1_000;

function build({ enabled = true } = {}) {
  const cache = {
    readOrCreate: vi.fn<CacheService['readOrCreate']>(),
    replaceStamped: vi
      .fn<CacheService['replaceStamped']>()
      .mockImplementation((_key, prefix) => Promise.resolve(`${prefix}-stamp`)),
  };
  const tracker = new GenerationTracker(
    cache as unknown as CacheService,
    fakeConfigService({ 'cache.l1Enabled': enabled, 'cache.l1GenerationTtlMs': TTL_MS }),
  );
  return { tracker, cache };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe('GenerationTracker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks Redis once per window and sees a new generation when the window ends', async () => {
    const { tracker, cache } = build();
    cache.readOrCreate.mockResolvedValueOnce('g1').mockResolvedValueOnce('g2');

    expect([await tracker.current('k'), await tracker.current('k')]).toEqual(['g1', 'g1']);
    vi.advanceTimersByTime(TTL_MS - 1);
    expect(await tracker.current('k')).toBe('g1');
    vi.advanceTimersByTime(1);
    expect(await tracker.current('k')).toBe('g2');
    expect(cache.readOrCreate).toHaveBeenCalledTimes(2);
  });

  // The value may have changed the moment after Redis read it, so a slow answer is already that old.
  it('counts the window from when the read was sent', async () => {
    const { tracker, cache } = build();
    const slow = deferred<string>();
    cache.readOrCreate.mockReturnValueOnce(slow.promise).mockResolvedValueOnce('g2');

    const first = tracker.current('k');
    vi.advanceTimersByTime(TTL_MS);
    slow.resolve('g1');

    expect(await first).toBe('g1');
    expect(await tracker.current('k')).toBe('g2');
  });

  it('shares one Redis read among concurrent callers', async () => {
    const { tracker, cache } = build();
    cache.readOrCreate.mockResolvedValue('g1');

    expect(await Promise.all([1, 2, 3].map(() => tracker.current('k')))).toEqual(['g1', 'g1', 'g1']);
    expect(cache.readOrCreate).toHaveBeenCalledTimes(1);
  });

  it('uses its own new generation at once, and never the same one twice', async () => {
    const { tracker, cache } = build();
    cache.readOrCreate.mockResolvedValue('g1');
    await tracker.current('k');

    expect(await tracker.renew('k')).toBe(true);
    const second = await tracker.current('k');
    await tracker.renew('k');
    const third = await tracker.current('k');

    expect(new Set(['g1', second, third]).size).toBe(3);
    expect(cache.readOrCreate).toHaveBeenCalledTimes(1);
  });

  it('is not put back by a read that was already under way when it changed', async () => {
    const { tracker, cache } = build();
    const slow = deferred<string>();
    cache.readOrCreate.mockReturnValueOnce(slow.promise);

    const early = tracker.current('k');
    await tracker.renew('k');
    const renewed = await tracker.current('k');
    slow.resolve('g1');
    await early;

    expect(renewed).not.toBe('g1');
    expect(await tracker.current('k')).toBe(renewed);
  });

  // Redis still holds the generation from before the write, so reading it back would undo the write.
  it.each([true, false])(
    'trusts no generation until Redis takes a change it refused (local cache on: %s)',
    async (enabled) => {
      const { tracker, cache } = build({ enabled });
      cache.readOrCreate.mockResolvedValue('g1');
      await tracker.current('k');
      cache.replaceStamped.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce('g2');

      expect(await tracker.renew('k')).toBe(false);
      expect([await tracker.current('k'), await tracker.current('k')]).toEqual([null, 'g2']);

      cache.readOrCreate.mockResolvedValue('g2');
      expect(await tracker.current('k')).toBe('g2');
      expect(cache.replaceStamped).toHaveBeenCalledTimes(3);
    },
  );

  it('still owes a later change when an earlier one lands', async () => {
    const { tracker, cache } = build();
    const slow = deferred<string>();
    cache.replaceStamped.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(null).mockResolvedValueOnce('g3');

    const earlier = tracker.renew('k');
    expect(await tracker.renew('k')).toBe(false);
    slow.resolve('g2');
    await earlier;

    expect(await tracker.current('k')).toBe('g3');
  });

  it('does not remember that Redis was unreachable', async () => {
    const { tracker, cache } = build();
    cache.readOrCreate.mockResolvedValueOnce(null).mockResolvedValueOnce('g1');

    expect([await tracker.current('k'), await tracker.current('k')]).toEqual([null, 'g1']);
  });

  it('asks Redis every time while the local cache is off', async () => {
    const { tracker, cache } = build({ enabled: false });
    cache.readOrCreate.mockResolvedValue('g1');

    await Promise.all([tracker.current('k'), tracker.current('k')]);
    await tracker.renew('k');
    await tracker.current('k');

    expect(cache.readOrCreate).toHaveBeenCalledTimes(3);
  });
});

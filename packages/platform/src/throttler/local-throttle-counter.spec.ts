import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalThrottleCounter } from './local-throttle-counter';

const TTL_MS = 60_000;
const BLOCK_MS = 300_000;
const LIMIT = 2;

describe('LocalThrottleCounter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const hit = (counter: LocalThrottleCounter, key = 'k', throttler = 'default') =>
    counter.increment(key, TTL_MS, LIMIT, BLOCK_MS, throttler);

  it('counts within one fixed window and starts over in the next', () => {
    const counter = new LocalThrottleCounter();

    expect(hit(counter)).toEqual({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 });
    vi.advanceTimersByTime(30_500);
    // Seconds rounded up, as the guard writes them into the headers.
    expect(hit(counter)).toEqual({ totalHits: 2, timeToExpire: 30, isBlocked: false, timeToBlockExpire: 0 });

    vi.advanceTimersByTime(29_500);
    expect(hit(counter)).toMatchObject({ totalHits: 1, timeToExpire: 60, isBlocked: false });
  });

  it('blocks past the limit for the block duration, which outlasts the window', () => {
    const counter = new LocalThrottleCounter();
    hit(counter);
    hit(counter);

    expect(hit(counter)).toMatchObject({ isBlocked: true, timeToBlockExpire: 300 });

    vi.advanceTimersByTime(TTL_MS * 2);
    expect(hit(counter)).toMatchObject({ isBlocked: true, timeToBlockExpire: 180 });

    vi.advanceTimersByTime(BLOCK_MS - TTL_MS * 2);
    expect(hit(counter)).toMatchObject({ totalHits: 1, isBlocked: false, timeToBlockExpire: 0 });
  });

  it('starts a fresh window when a block shorter than the window ends', () => {
    const counter = new LocalThrottleCounter();
    const shortBlock = () => counter.increment('k', TTL_MS, LIMIT, 1_000, 'default');
    shortBlock();
    shortBlock();
    expect(shortBlock().isBlocked).toBe(true);

    vi.advanceTimersByTime(1_000);

    expect(shortBlock()).toMatchObject({ totalHits: 1, isBlocked: false });
  });

  it('keeps two throttlers on one key apart', () => {
    const counter = new LocalThrottleCounter();
    hit(counter, 'k', 'default');
    hit(counter, 'k', 'default');

    expect(hit(counter, 'k', 'account').totalHits).toBe(1);
    expect(hit(counter, 'k', 'default').isBlocked).toBe(true);
    expect(hit(counter, 'k', 'account').isBlocked).toBe(false);
  });

  it('drops the key left idle longest once full, and never grows past its cap', () => {
    const counter = new LocalThrottleCounter(3);
    hit(counter, 'attacker');
    hit(counter, 'idle');
    hit(counter, 'other');
    hit(counter, 'attacker');

    hit(counter, 'new');

    expect(counter.size).toBe(3);
    expect(hit(counter, 'attacker').isBlocked).toBe(true);
    expect(hit(counter, 'idle').totalHits).toBe(1);
    expect(counter.size).toBe(3);
  });
});

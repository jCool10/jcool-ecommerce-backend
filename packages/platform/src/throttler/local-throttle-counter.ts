import type { ThrottlerStorage } from '@nestjs/throttler';

export type ThrottleRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

interface Window {
  hits: number;
  endsAt: number;
  blockedUntil: number;
}

const MAX_KEYS = 50_000;

/**
 * Fixed-window counts held in this process, answering in the shape the Redis storage does. Not
 * `ThrottlerStorageService`: that one keeps every key it sees for as long as its window runs, so a
 * flood from many addresses would grow the heap exactly when Redis is already gone.
 */
export class LocalThrottleCounter {
  // Kept least-recently-hit first, so making room drops idle keys and never one still being hammered.
  private readonly windows = new Map<string, Window>();

  constructor(private readonly maxKeys = MAX_KEYS) {}

  get size(): number {
    return this.windows.size;
  }

  increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): ThrottleRecord {
    const id = `${throttlerName}:${key}`;
    const now = Date.now();
    const window = this.current(id, now, ttl);

    window.hits += 1;
    if (window.hits > limit && window.blockedUntil === 0) {
      window.blockedUntil = now + blockDuration;
    }
    this.touch(id, window);

    return {
      totalHits: window.hits,
      timeToExpire: toSeconds(window.endsAt - now),
      isBlocked: window.blockedUntil > now,
      timeToBlockExpire: toSeconds(window.blockedUntil - now),
    };
  }

  // A block outlives its window, and the first hit after it starts a fresh one.
  private current(id: string, now: number, ttl: number): Window {
    const existing = this.windows.get(id);
    if (existing) {
      const blocked = existing.blockedUntil > now;
      if (blocked && existing.endsAt <= now) existing.endsAt = now + ttl;
      if (blocked || (existing.blockedUntil === 0 && existing.endsAt > now)) return existing;
    }
    return { hits: 0, endsAt: now + ttl, blockedUntil: 0 };
  }

  private touch(id: string, window: Window): void {
    this.windows.delete(id);
    this.windows.set(id, window);
    if (this.windows.size > this.maxKeys) this.dropIdle();
  }

  // A hundredth at a time: a Map walks over every key deleted from its front to find the first live
  // one, so dropping a single key per hit would cost a scan per request in the middle of a flood.
  private dropIdle(): void {
    let surplus = Math.ceil(this.maxKeys / 100);
    for (const id of this.windows.keys()) {
      this.windows.delete(id);
      surplus -= 1;
      if (surplus === 0) return;
    }
  }
}

const toSeconds = (ms: number): number => Math.max(0, Math.ceil(ms / 1000));

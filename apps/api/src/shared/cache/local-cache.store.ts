import { LRUCache } from 'lru-cache';

/** A bounded map in this process's memory. Whether a value is still good is the caller's to check. */
export class LocalCacheStore<V extends NonNullable<unknown>> {
  private readonly entries: LRUCache<string, V> | null;

  /** 0 keeps nothing, which is how the local cache is switched off. */
  constructor(maxWeight: number) {
    this.entries = maxWeight > 0 ? new LRUCache<string, V>({ maxSize: maxWeight }) : null;
  }

  get weight(): number {
    return this.entries?.calculatedSize ?? 0;
  }

  get(key: string): V | undefined {
    return this.entries?.get(key);
  }

  /** Freezes `value`: every reader gets this same reference, so a write to it would reach them all. */
  set(key: string, value: V, weight = 1): void {
    this.entries?.set(key, deepFreeze(value), { size: Math.max(1, weight) });
  }

  delete(key: string): void {
    this.entries?.delete(key);
  }
}

// Setters on a frozen Date still work, so nothing may call one on a cached value.
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

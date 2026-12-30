import type { CacheName } from '@jcool/metrics-port';

/**
 * How long a reader that joined another's lookup stays once its region is over the limit. A source
 * that is well answers inside it, also when another replica asks it and this one polls for the entry,
 * so only one that hangs sends anyone away.
 */
const JOIN_GRACE_MS = 100;
const RECHECK_MS = 25;

/** A lookup the cache could not answer, refused because too many others are waiting already. */
export class CacheRegionBusyError extends Error {
  constructor(region: CacheName) {
    super(`too many ${region} lookups are waiting on their source`);
    this.name = 'CacheRegionBusyError';
  }
}

interface RunningLookup {
  startedAt: number;
  result: Promise<unknown>;
}

interface RegionLoad {
  /** Lookups running, one per key. */
  lookups: number;
  /** Readers waiting on them. */
  readers: number;
}

/**
 * Bounds what a source that hangs can hold in this process, without refusing the crowd that one
 * answer would serve. A key has one lookup at a time and at most `limit` keys have one; every other
 * reader of the key joins it. Past `limit` readers in all, those that joined leave after the grace.
 */
export class SourceWaitLimiter {
  private readonly running = new Map<string, RunningLookup>();
  private readonly loads = new Map<CacheName, RegionLoad>();

  /** Runs `lookup`, or waits for the one already running under `key`; `CacheRegionBusyError` with no room for either. */
  async run<T>(region: CacheName, limit: number, key: string, lookup: () => Promise<T>): Promise<T> {
    const load = this.loadOf(region);
    const joined = this.running.get(key);
    if (!joined && load.lookups >= limit) {
      throw new CacheRegionBusyError(region);
    }
    load.readers += 1;
    try {
      return (await (joined ? this.waitWhileRoom(joined, region, limit) : this.start(key, load, lookup))) as T;
    } finally {
      load.readers -= 1;
    }
  }

  private start<T>(key: string, load: RegionLoad, lookup: () => Promise<T>): Promise<T> {
    load.lookups += 1;
    const result = lookup().finally(() => {
      load.lookups -= 1;
      this.running.delete(key);
    });
    this.running.set(key, { startedAt: Date.now(), result });
    return result;
  }

  private async waitWhileRoom(
    { startedAt, result }: RunningLookup,
    region: CacheName,
    limit: number,
  ): Promise<unknown> {
    const load = this.loadOf(region);
    const graceMs = startedAt + JOIN_GRACE_MS - Date.now();
    if (graceMs > 0 && (await settlesWithin(result, graceMs))) {
      return result;
    }
    // Never refused straight from the timer above: after a stall of this process it fires before an
    // answer that has already arrived is read.
    while (!(await settlesWithin(result, RECHECK_MS))) {
      if (load.readers > limit) {
        throw new CacheRegionBusyError(region);
      }
    }
    return result;
  }

  private loadOf(region: CacheName): RegionLoad {
    let load = this.loads.get(region);
    if (!load) {
      load = { lookups: 0, readers: 0 };
      this.loads.set(region, load);
    }
    return load;
  }
}

function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const settled = () => {
      clearTimeout(timer);
      resolve(true);
    };
    promise.then(settled, settled);
  });
}

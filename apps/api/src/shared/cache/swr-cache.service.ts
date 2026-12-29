import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { createLogSampler, withSpan } from '@jcool/platform/observability';
import { toError } from '@jcool/kernel';
import { METRICS, type CacheName, type MetricsPort } from '@jcool/metrics-port';
import { CacheService } from './cache.service';
import { LocalCacheFactory } from './local-cache.factory';
import type { LocalCacheStore } from './local-cache.store';
import { SingleFlightLock } from './single-flight.lock';
import { computeHardTtlMs, isEnvelope, isFresh, makeEnvelope, type CacheEnvelope, type TtlPolicy } from './ttl-policy';

const POLL_INTERVAL_MS = 25;

const LOG_CONTEXT = 'SwrCache';
const LOG_SAMPLE_WINDOW_MS = 10_000;
const UNLABELLED = '(unlabelled)';

/**
 * `decode` must throw on a payload it does not recognise: the entry is then treated as absent and
 * overwritten by the next rebuild, instead of poisoning the key until its TTL runs out.
 */
export interface CacheCodec<T> {
  // Never called with an absent value: the read-through does not store one.
  encode(value: NonNullable<T>): unknown;
  decode(raw: unknown): T;
  /** How many entries of the local cache's limit this value takes up. 1 when left out. */
  weigh?(value: NonNullable<T>): number;
}

/** One cache's metric label and its share of this process's memory. */
export interface CacheRegion {
  name: CacheName;
  local: LocalCacheStore<CacheEnvelope<unknown>>;
  /** Most lookups that may wait on the source at once in this process; no limit when left out. */
  maxWaiting?: number;
}

/** A lookup the cache could not answer, refused because `maxWaiting` others are waiting already. */
export class CacheRegionBusyError extends Error {
  constructor(region: CacheName) {
    super(`too many ${region} lookups are waiting on their source`);
    this.name = 'CacheRegionBusyError';
  }
}

export interface SwrReadOptions<T> {
  policy?: TtlPolicy;
  /** The catalog's when left out. */
  region?: CacheRegion;
  codec?: CacheCodec<T>;
  /**
   * Names the shape of the key on the rebuild span, so rebuilds can be grouped by what is being
   * rebuilt. The key itself is on the span too, but it carries an id and a generation counter and
   * so groups nothing.
   */
  label?: string;
}

interface ResolvedOptions<T> {
  policy: TtlPolicy;
  region: CacheRegion;
  codec?: CacheCodec<T>;
  label?: string;
}

/**
 * Three mechanisms, each covering what the others cannot: a single-flight lock so one expiring key
 * costs one rebuild rather than one per request, stale-while-revalidate so nobody waits on that
 * rebuild, and TTL jitter so keys written together do not expire together. Redis is never
 * load-bearing here either: any failure degrades to reading through to `rebuild`, once per key per
 * process at a time, so an outage multiplies source reads by the replica count, not by the traffic.
 *
 * With `CACHE_L1_ENABLED`, decoded entries are also kept in this process and answer without Redis.
 * They keep the `freshUntil` they were written with, so the two tiers never add up to a longer one.
 */
@Injectable()
export class SwrCacheService {
  readonly defaultPolicy: TtlPolicy;
  private readonly shouldLog = createLogSampler(LOG_SAMPLE_WINDOW_MS);
  private readonly localReads = new Map<string, Promise<unknown>>();
  private readonly waiting = new Map<CacheName, number>();
  private readonly catalog: CacheRegion;

  constructor(
    private readonly cache: CacheService,
    private readonly singleFlightLock: SingleFlightLock,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
    private readonly logger: PinoLogger,
    localCaches: LocalCacheFactory,
  ) {
    this.catalog = { name: 'catalog', local: localCaches.create('catalog') };
    this.defaultPolicy = {
      softTtlMs: config.getOrThrow<number>('cache.softTtlMs'),
      staleWindowMs: config.getOrThrow<number>('cache.staleWindowMs'),
      jitterMs: config.getOrThrow<number>('cache.jitterMs'),
      leaseMs: config.getOrThrow<number>('cache.leaseMs'),
      waitMs: config.getOrThrow<number>('cache.waitMs'),
    };
    logger.setContext(LOG_CONTEXT);
  }

  /**
   * `key` reaches logs and span attributes verbatim, so it must hold nothing unsafe to hand an
   * operator — a personal id, an email, a token. Callers keying per user hash that part first.
   */
  async readThroughSwr<T>(key: string, rebuild: () => Promise<T>, options: SwrReadOptions<T> = {}): Promise<T> {
    const resolved: ResolvedOptions<T> = {
      policy: options.policy ?? this.defaultPolicy,
      region: options.region ?? this.catalog,
      codec: options.codec,
      label: options.label,
    };
    const { region } = resolved;

    const local = region.local.get(key) as CacheEnvelope<T> | undefined;
    if (local && isFresh(local)) {
      this.metrics.recordCacheOperation(region.name, 'hit_local');
      return local.data;
    }

    const read = await this.cache.read<unknown>(key);
    if (read.status === 'error') {
      // Redis is unreachable, so the lock would be too: skip the single-flight dance entirely.
      this.metrics.recordCacheOperation(region.name, 'error_fallthrough');
      if (this.isBusy(region)) throw new CacheRegionBusyError(region.name);
      return this.countWaiting(region, () => this.readThroughShared(key, rebuild));
    }

    const envelope = read.status === 'hit' ? this.toEnvelope<T>(key, read.value, resolved) : null;
    if (envelope && isFresh(envelope)) {
      this.metrics.recordCacheOperation(region.name, 'hit_fresh');
      return envelope.data;
    }
    if (envelope) {
      this.metrics.recordCacheOperation(region.name, 'hit_stale');
      this.refreshInBackground(key, rebuild, resolved);
      return envelope.data;
    }

    if (this.isBusy(region)) {
      this.metrics.recordCacheOperation(region.name, 'miss');
      throw new CacheRegionBusyError(region.name);
    }
    return this.countWaiting(region, () => this.rebuildSingleFlight(key, rebuild, resolved));
  }

  private isBusy({ name, maxWaiting }: CacheRegion): boolean {
    return maxWaiting !== undefined && (this.waiting.get(name) ?? 0) >= maxWaiting;
  }

  private async countWaiting<T>({ name }: CacheRegion, read: () => Promise<T>): Promise<T> {
    this.waiting.set(name, (this.waiting.get(name) ?? 0) + 1);
    try {
      return await read();
    } finally {
      this.waiting.set(name, (this.waiting.get(name) ?? 0) - 1);
    }
  }

  private async rebuildSingleFlight<T>(
    key: string,
    rebuild: () => Promise<T>,
    options: ResolvedOptions<T>,
  ): Promise<T> {
    const attempt = await this.singleFlightLock.acquire(lockKeyFor(key), options.policy.leaseMs);
    if (attempt.status === 'error') {
      this.metrics.recordCacheOperation(options.region.name, 'error_fallthrough');
      return this.readThroughShared(key, rebuild);
    }

    // Recorded here rather than at the read, so exactly one of hit_local/hit_fresh/hit_stale/miss/
    // error_fallthrough is counted per lookup and a hit ratio stays a ratio.
    this.metrics.recordCacheOperation(options.region.name, 'miss');

    if (attempt.status === 'acquired') {
      this.metrics.recordCacheOperation(options.region.name, 'lock_acquired');
      try {
        const filled = await this.readFreshEnvelope(key, options);
        // The previous holder finished between this caller's read and its acquire: the lock is free
        // because the value is already there. Rebuilding again is the herd this whole class prevents.
        // Shared, so a waiter in this process that outlasts its budget joins this read.
        return filled
          ? filled.data
          : await this.rebuildAndStore(key, () => this.readThroughShared(key, rebuild), options, 'miss');
      } finally {
        await this.singleFlightLock.release(lockKeyFor(key), attempt.token);
      }
    }

    this.metrics.recordCacheOperation(options.region.name, 'lock_wait');
    const filled = await this.waitForEnvelope(key, options);
    if (filled) {
      return filled.data;
    }
    // The holder is slower than the budget, or let the lock go without storing a value. Reading
    // through is the one case where the herd is not fully suppressed, hence its own count.
    this.metrics.recordCacheOperation(options.region.name, 'lock_timeout');
    // Sampled per key shape: a stampede times out every waiter at once, and one line each would
    // put its heaviest logging exactly where the cache is already failing to absorb load.
    if (this.shouldLog(options.label ?? UNLABELLED)) {
      this.logger.warn(
        {
          key,
          label: options.label,
          waitMs: options.policy.waitMs,
          leaseMs: options.policy.leaseMs,
        },
        'cache rebuild lock timed out, reading through',
      );
    }
    return this.readThroughShared(key, rebuild);
  }

  /**
   * The read-through for every path that cannot use Redis: the bypasses above, and a caller that
   * could not even build its key. Callers that arrive while one is running share its result, success
   * or failure; nothing is kept once it settles, so the next lookup reads the source again rather
   * than a value this process never stored.
   */
  readThroughShared<T>(key: string, rebuild: () => Promise<T>): Promise<T> {
    const running = this.localReads.get(key) as Promise<T> | undefined;
    if (running) {
      return running;
    }
    const read = (async () => rebuild())().finally(() => this.localReads.delete(key));
    this.localReads.set(key, read);
    return read;
  }

  /**
   * Fire-and-forget by design — the caller already has an answer — so a failure here must leave the
   * stale entry in place rather than surface, and losing the lock is normal under load, not an error.
   */
  private refreshInBackground<T>(key: string, rebuild: () => Promise<T>, options: ResolvedOptions<T>): void {
    void this.refreshIfUncontended(key, rebuild, options).catch((caught: unknown) => {
      this.logger.warn({ key, err: toError(caught) }, 'background cache rebuild failed, serving stale');
    });
  }

  private async refreshIfUncontended<T>(
    key: string,
    rebuild: () => Promise<T>,
    options: ResolvedOptions<T>,
  ): Promise<void> {
    const attempt = await this.singleFlightLock.acquire(lockKeyFor(key), options.policy.leaseMs);
    if (attempt.status !== 'acquired') {
      return;
    }
    this.metrics.recordCacheOperation(options.region.name, 'lock_acquired');
    try {
      if (!(await this.readFreshEnvelope(key, options))) {
        await this.rebuildAndStore(key, rebuild, options, 'hit_stale');
      }
    } finally {
      await this.singleFlightLock.release(lockKeyFor(key), attempt.token);
    }
  }

  /**
   * `trigger` is the lookup outcome that caused this rebuild — a cold key, or one that went stale
   * under a reader. It is the difference between "the cache is not absorbing load" and "the cache
   * is refreshing itself while readers are served", which the rebuild count alone cannot tell.
   */
  private rebuildAndStore<T>(
    key: string,
    rebuild: () => Promise<T>,
    options: ResolvedOptions<T>,
    trigger: 'miss' | 'hit_stale',
  ): Promise<T> {
    // The source read is the expensive half of a cache lookup and the only half nothing else times:
    // the auto-instrumented pg span sits under it with no idea it is serving a rebuild.
    return withSpan('cache.rebuild', async (span) => {
      span.setAttributes({ 'cache.key': key, 'cache.result': trigger });
      if (options.label) {
        span.setAttribute('cache.key_template', options.label);
      }

      const startedAt = Date.now();
      const data = await rebuild();
      const rebuildMs = Date.now() - startedAt;
      span.setAttribute('cache.rebuild_ms', rebuildMs);
      this.metrics.observeCacheRebuild(options.region.name, rebuildMs / 1000);
      this.metrics.recordCacheOperation(options.region.name, 'rebuild');

      // An absent value is never stored. Negative caching is a per-domain call — a flood of unknown
      // ids would otherwise fill the keyspace with tombstones that evict live entries — so callers
      // that want it cache their own sentinel instead.
      if (data == null) {
        return data;
      }

      try {
        const payload = options.codec ? options.codec.encode(data) : data;
        const envelope = makeEnvelope(payload, options.policy);
        this.keepLocally(key, { data, freshUntil: envelope.freshUntil }, options);
        const stored = await this.cache.writeMs(key, envelope, computeHardTtlMs(options.policy));
        if (!stored) {
          // A Redis that reads fine but refuses writes (out of memory, say) would otherwise look
          // like a permanent miss rate with no errors at all.
          this.metrics.recordCacheOperation(options.region.name, 'store_rejected');
        }
      } catch (caught) {
        // `encode` is the caller's code and may throw. The value is already answered from the
        // source, so failing to file it away must not turn a served read into a 500.
        this.logger.warn({ key, err: toError(caught) }, 'cache store failed');
        this.metrics.recordCacheOperation(options.region.name, 'store_rejected');
      }
      return data;
    });
  }

  private async readFreshEnvelope<T>(key: string, options: ResolvedOptions<T>): Promise<CacheEnvelope<T> | null> {
    const read = await this.cache.read<unknown>(key);
    if (read.status !== 'hit') {
      return null;
    }
    // Quiet: this re-read follows one that already reported any drift on this key, for this caller.
    const envelope = this.toEnvelope<T>(key, read.value, options, false);
    return envelope && isFresh(envelope) ? envelope : null;
  }

  // Reads before it sleeps: the holder may have written between this caller's own read and its
  // failed acquire, and a waiter should never pay a poll interval for a value already there.
  private async waitForEnvelope<T>(key: string, options: ResolvedOptions<T>): Promise<CacheEnvelope<T> | null> {
    const deadline = Date.now() + options.policy.waitMs;
    for (;;) {
      const read = await this.cache.read<unknown>(key);
      if (read.status === 'error') {
        return null;
      }
      if (read.status === 'hit') {
        // Present but unreadable is as final as an outage here: the holder wrote it, so waiting
        // longer cannot make it decode.
        return this.toEnvelope<T>(key, read.value, options);
      }
      // A holder can finish without storing anything — an absent value is never cached, a rebuild
      // can throw, a write can be refused — and then no amount of waiting produces a value, so the
      // lock disappearing is the signal to stop and read through. One last look first: the holder may
      // have stored the value and let go since the read above.
      if (!(await this.singleFlightLock.isHeld(lockKeyFor(key)))) {
        return this.readFreshEnvelope(key, options);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return null;
      }
      await sleep(Math.min(POLL_INTERVAL_MS, remaining));
    }
  }

  private toEnvelope<T>(
    key: string,
    value: unknown,
    options: ResolvedOptions<T>,
    warnOnDrift = true,
  ): CacheEnvelope<T> | null {
    if (!isEnvelope<unknown>(value)) {
      return null;
    }
    try {
      const data = options.codec ? options.codec.decode(value.data) : (value.data as T);
      const envelope = { data, freshUntil: value.freshUntil };
      if (isFresh(envelope)) this.keepLocally(key, envelope, options);
      return envelope;
    } catch (caught) {
      if (warnOnDrift) {
        this.logger.warn({ key, err: toError(caught) }, 'discarding undecodable cache entry');
      }
      return null;
    }
  }

  private keepLocally<T>(key: string, envelope: CacheEnvelope<T>, { codec, region }: ResolvedOptions<T>): void {
    if (envelope.data == null) return;
    region.local.set(key, envelope, codec?.weigh?.(envelope.data));
  }
}

// Namespaced off the data key so the lock expires and is scanned independently of the value it guards.
function lockKeyFor(key: string): string {
  return `${key}:lock`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import {
  LocalCacheFactory,
  SwrCacheService,
  type CacheCodec,
  type CacheEnvelope,
  type CacheRegion,
  type TtlPolicy,
} from '@shared/cache';
import { type StockAvailability, isAvailabilityResponse } from '@jcool/internal-contracts';
import { toError } from '@jcool/kernel';
import { METRICS, type MetricsPort } from '@jcool/metrics-port';
import { createLogSampler } from '@jcool/platform/observability';
import type { StockAvailabilityPort, StockReading } from '../../application/catalog/ports';
import {
  STOCK_AVAILABILITY_BREAKER,
  StockAvailabilityHttpClient,
  isInventoryServiceFault,
} from './stock-availability.http-client';

// The trailing `vN` is the cached payload's shape version, as in `catalog-cache.keys`.
const NAMESPACE = 'availability:v1';
const FRESH_MS = 1_000;
const LEASE_HEADROOM_MS = 500;
// Products viewed within one second of each other, not the catalog's size.
const MAX_LOCAL_ENTRIES = 1_000;
const LOG_CONTEXT = 'StockAvailability';
const LOG_SAMPLE_WINDOW_MS = 10_000;

interface FetchedReading {
  asOf: Date;
  levels: Map<string, StockAvailability>;
}

const CODEC: CacheCodec<FetchedReading> = {
  encode: ({ asOf, levels }) => ({ asOf: asOf.getTime(), levels: Object.fromEntries(levels) }),
  decode: (raw) => {
    const asOf = (raw as { asOf?: unknown } | null)?.asOf;
    if (typeof asOf !== 'number' || !isAvailabilityResponse(raw)) throw new Error('not a stock reading');
    return { asOf: new Date(asOf), levels: new Map(Object.entries(raw.levels)) };
  },
};

/**
 * Stock levels shared across replicas for one second. Unlike the catalog there is no stale window: a
 * page nobody opened for a while would otherwise answer its first reader with the level it had then.
 */
@Injectable()
export class CachingStockAvailabilityAdapter implements StockAvailabilityPort {
  private readonly policy: TtlPolicy;
  private readonly region: CacheRegion;
  private readonly shouldLog = createLogSampler(LOG_SAMPLE_WINDOW_MS);

  constructor(
    private readonly source: StockAvailabilityHttpClient,
    private readonly swrCacheService: SwrCacheService,
    localCaches: LocalCacheFactory,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
    const timeoutMs = config.getOrThrow<number>('inventoryService.timeoutMs');
    const { maxInFlight } = config.getOrThrow<{ maxInFlight: number }>('resilience.loadShedding');
    this.policy = {
      softTtlMs: FRESH_MS,
      staleWindowMs: 0,
      jitterMs: 0,
      leaseMs: timeoutMs + LEASE_HEADROOM_MS,
      waitMs: timeoutMs,
    };
    this.region = {
      name: 'availability',
      local: localCaches.create<CacheEnvelope<unknown>>('availability', MAX_LOCAL_ENTRIES),
      // Half the request slots: until the breaker opens, a hung inventory-service would take them all
      // and the product pages with them.
      maxWaiting: maxInFlight === 0 ? undefined : Math.ceil(maxInFlight / 2),
    };
  }

  async levelsOf(variantIds: string[]): Promise<StockReading> {
    const askedAt = new Date();
    try {
      return await this.swrCacheService.readThroughSwr(keyOf(variantIds), () => this.fetch(variantIds), {
        policy: this.policy,
        region: this.region,
        codec: CODEC,
        label: 'availability.product',
      });
    } catch (error) {
      // Never cached: one replica's open circuit would otherwise answer for every other one.
      this.metrics.recordBreakerCall(STOCK_AVAILABILITY_BREAKER, 'fallback');
      this.logFailure(error);
      return { asOf: askedAt, levels: new Map(variantIds.map((variantId) => [variantId, 'UNKNOWN'])) };
    }
  }

  private async fetch(variantIds: string[]): Promise<FetchedReading> {
    const asOf = new Date();
    return { asOf, levels: await this.source.fetchLevels(variantIds) };
  }

  // A refusal does not pass on its own the way an outage does: the token or the contract is wrong.
  private logFailure(error: unknown): void {
    const level = isInventoryServiceFault(error) ? 'warn' : 'error';
    if (!this.shouldLog(level)) return;
    this.logger[level]({ err: toError(error) }, 'stock levels unavailable, answering UNKNOWN');
  }
}

function keyOf(variantIds: string[]): string {
  const digest = createHash('sha256')
    .update([...variantIds].sort().join(','))
    .digest('hex');
  return `${NAMESPACE}:${digest.slice(0, 32)}`;
}

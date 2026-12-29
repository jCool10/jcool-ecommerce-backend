import type { ConfigService } from '@nestjs/config';
import type { ClsService } from 'nestjs-cls';
import { MAX_AVAILABILITY_BATCH, type StockAvailability, availabilityOf, stockRoutes } from '@jcool/internal-contracts';
import { correlationHeaders } from '@jcool/platform/observability';
import type { CircuitBreakerFactory, OutboundCall } from '@jcool/platform/resilience';

// Not `inventory-service`: that is the order-service's breaker, and its opening stops checkout.
export const STOCK_AVAILABILITY_BREAKER = 'stock_availability';

// Above the call's own deadline, so a slow call ends on its abort signal rather than the breaker.
const BREAKER_HEADROOM_MS = 500;

export interface InventoryServiceOptions {
  url: string;
  token: string;
  timeoutMs: number;
}

/** The inventory-service answered, but not with the levels asked for. */
export class InventoryServiceRejection extends Error {
  constructor(readonly status: number) {
    super(`inventory-service ${stockRoutes.availability} answered ${status} without the levels asked for`);
    this.name = 'InventoryServiceRejection';
  }
}

/** Only a 5xx or no answer at all says the service is unwell; anything else is about our request. */
export function isInventoryServiceFault(error: unknown): boolean {
  return !(error instanceof InventoryServiceRejection) || error.status >= 500;
}

/** Stock levels over the inventory-service's internal API. No retry: a page view cannot wait for one. */
export class StockAvailabilityHttpClient {
  constructor(
    private readonly options: InventoryServiceOptions,
    private readonly breaker: OutboundCall,
    private readonly cls: ClsService,
  ) {}

  /** Rejects unless every variant got a level. */
  async fetchLevels(variantIds: string[]): Promise<Map<string, StockAvailability>> {
    const batches: string[][] = [];
    for (let start = 0; start < variantIds.length; start += MAX_AVAILABILITY_BATCH) {
      batches.push(variantIds.slice(start, start + MAX_AVAILABILITY_BATCH));
    }
    const levels = await Promise.all(batches.map((batch) => this.fetchBatch(batch)));
    return new Map(levels.flatMap((batch) => [...batch]));
  }

  private fetchBatch(variantIds: string[]): Promise<Map<string, StockAvailability>> {
    return this.breaker.run(async () => {
      const response = await fetch(new URL(stockRoutes.availability, this.options.url), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.options.token}`,
          'content-type': 'application/json',
          ...correlationHeaders(this.cls),
        },
        body: JSON.stringify({ variantIds }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      if (!response.ok) {
        // Unread, the body would hold its socket until GC.
        await response.body?.cancel();
        throw new InventoryServiceRejection(response.status);
      }
      const levels = availabilityOf(await response.json().catch(unparsedAsNull), variantIds);
      if (!levels) throw new InventoryServiceRejection(response.status);
      return levels;
    });
  }
}

// A body that is not JSON is still an answer; a read cut off by the deadline is not.
function unparsedAsNull(error: unknown): null {
  if (error instanceof SyntaxError) return null;
  throw error;
}

export function createStockAvailabilityHttpClient(
  config: ConfigService,
  breakers: CircuitBreakerFactory,
  cls: ClsService,
): StockAvailabilityHttpClient {
  const timeoutMs = config.getOrThrow<number>('inventoryService.timeoutMs');
  return new StockAvailabilityHttpClient(
    {
      url: config.getOrThrow<string>('inventoryService.url'),
      token: config.getOrThrow<string>('inventoryService.token'),
      timeoutMs,
    },
    breakers.create(STOCK_AVAILABILITY_BREAKER, {
      timeoutMs: timeoutMs + BREAKER_HEADROOM_MS,
      isDownstreamFault: isInventoryServiceFault,
    }),
    cls,
  );
}

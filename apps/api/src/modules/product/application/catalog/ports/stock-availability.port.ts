import type { StockAvailability } from '@jcool/internal-contracts';

export const STOCK_AVAILABILITY = Symbol('STOCK_AVAILABILITY');

/** `UNKNOWN` when the inventory-service could not be asked; the storefront should still let a buyer try. */
export type VariantAvailability = StockAvailability | 'UNKNOWN';

export interface StockReading {
  /** No later than the moment the levels were true. */
  asOf: Date;
  /** Has every variant asked for. */
  levels: Map<string, VariantAvailability>;
}

/** For display only: up to two seconds old by design, so nothing may decide a sale on it. */
export interface StockAvailabilityPort {
  /** Never rejects: stock that cannot be read is `UNKNOWN`. */
  levelsOf(variantIds: string[]): Promise<StockReading>;
}

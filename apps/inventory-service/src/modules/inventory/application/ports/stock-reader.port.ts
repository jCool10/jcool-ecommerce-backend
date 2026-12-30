import type { StockStamp } from './stock-repository.port';

export const STOCK_READER = Symbol('STOCK_READER');

/** Reads for display: no locks, so an answer can be out of date before it arrives. Never reserve off it. */
export interface StockReaderPort {
  /** Units left for sale per variant; a variant with no stock row is left out. */
  availableOf(variantIds: string[]): Promise<Map<string, number>>;

  /** The same units with the version they were read at. */
  stampsOf(variantIds: string[]): Promise<StockStamp[]>;

  /** With the time since the row was last written, by the database's clock. */
  agedStampsOf(variantIds: string[]): Promise<(StockStamp & { ageMs: number })[]>;
}

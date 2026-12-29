export const STOCK_READER = Symbol('STOCK_READER');

/** Reads for display: no locks, so an answer can be out of date before it arrives. Never reserve off it. */
export interface StockReaderPort {
  /** Units left for sale per variant; a variant with no stock row is left out. */
  availableOf(variantIds: string[]): Promise<Map<string, number>>;
}

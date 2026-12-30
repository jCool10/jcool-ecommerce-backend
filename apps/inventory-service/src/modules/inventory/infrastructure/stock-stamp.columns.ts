import { sql } from 'drizzle-orm';
import { stockLevels } from './schema/stock.schema';

/** For a select, or for RETURNING, where it reads the row as just written. */
export const STOCK_STAMP = {
  variantId: stockLevels.variantId,
  available: sql<number>`${stockLevels.quantityOnHand} - ${stockLevels.quantityReserved}`,
  version: stockLevels.version,
};

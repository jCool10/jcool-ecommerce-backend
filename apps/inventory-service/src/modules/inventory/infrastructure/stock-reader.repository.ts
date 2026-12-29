import { Inject, Injectable } from '@nestjs/common';
import { inArray, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../../../database';
import type { StockReaderPort } from '../application/ports/stock-reader.port';
import { stockLevels } from './schema/stock.schema';

@Injectable()
export class StockReaderRepository implements StockReaderPort {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async availableOf(variantIds: string[]): Promise<Map<string, number>> {
    const rows = await this.db
      .select({
        variantId: stockLevels.variantId,
        available: sql<number>`${stockLevels.quantityOnHand} - ${stockLevels.quantityReserved}`,
      })
      .from(stockLevels)
      .where(inArray(stockLevels.variantId, variantIds));
    return new Map(rows.map(({ variantId, available }) => [variantId, available]));
  }
}

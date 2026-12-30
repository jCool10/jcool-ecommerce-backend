import { Inject, Injectable } from '@nestjs/common';
import { inArray, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../../../database';
import type { StockReaderPort } from '../application/ports/stock-reader.port';
import type { StockStamp } from '../application/ports/stock-repository.port';
import { stockLevels } from './schema/stock.schema';
import { STOCK_STAMP } from './stock-stamp.columns';

@Injectable()
export class StockReaderRepository implements StockReaderPort {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async availableOf(variantIds: string[]): Promise<Map<string, number>> {
    return new Map((await this.stampsOf(variantIds)).map(({ variantId, available }) => [variantId, available]));
  }

  stampsOf(variantIds: string[]): Promise<StockStamp[]> {
    return this.db.select(STOCK_STAMP).from(stockLevels).where(inArray(stockLevels.variantId, variantIds));
  }

  agedStampsOf(variantIds: string[]): Promise<(StockStamp & { ageMs: number })[]> {
    const ageMs = sql`extract(epoch from clock_timestamp() - ${stockLevels.updatedAt}) * 1000`.mapWith(Number);
    return this.db
      .select({ ...STOCK_STAMP, ageMs })
      .from(stockLevels)
      .where(inArray(stockLevels.variantId, variantIds));
  }
}

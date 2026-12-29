import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { StockAvailability } from '@jcool/internal-contracts';
import { STOCK_READER, type StockReaderPort } from './ports/stock-reader.port';

@Injectable()
export class StockAvailabilityService {
  private readonly lowThreshold: number;

  constructor(
    @Inject(STOCK_READER) private readonly stock: StockReaderPort,
    config: ConfigService,
  ) {
    this.lowThreshold = config.getOrThrow<number>('inventory.lowStockThreshold');
  }

  async levelsOf(variantIds: string[]): Promise<Map<string, StockAvailability>> {
    const available = await this.stock.availableOf(variantIds);
    return new Map(variantIds.map((variantId) => [variantId, this.gradeOf(available.get(variantId) ?? 0)]));
  }

  private gradeOf(available: number): StockAvailability {
    if (available <= 0) return 'OUT_OF_STOCK';
    return available <= this.lowThreshold ? 'LOW_STOCK' : 'IN_STOCK';
  }
}

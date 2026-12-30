import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { STOCK_ADMIN, type StockAdminPort, type StockView } from './ports/stock-admin.port';
import { StockGateService } from './stock-gate.service';

const LOG_CONTEXT = 'StockAdminService';

/**
 * `setOnHand` creates the row it cannot find ("this SKU now has 40 units" stands on its own), while
 * `adjust` 404s: "add 40" against an uninitialised SKU would invent a starting point nobody set.
 * Neither checks the variant against Catalog — Inventory holds no FK to `product_variants` by
 * design, and asking across would be the cross-context read that boundary exists to prevent.
 */
@Injectable()
export class StockAdminService {
  constructor(
    @Inject(STOCK_ADMIN) private readonly stockAdmin: StockAdminPort,
    private readonly gate: StockGateService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  async getLevel(variantId: string): Promise<StockView> {
    const level = await this.stockAdmin.getLevel(variantId);
    if (level === null) {
      throw new NotFoundException(`No stock level for variant: ${variantId}`);
    }
    return level;
  }

  async setOnHand(variantId: string, quantity: number, expectedOnHand?: number): Promise<StockView> {
    const level = await this.stockAdmin.setOnHand(variantId, quantity, expectedOnHand);
    this.logger.info({ variantId, quantityOnHand: quantity }, 'stock level set by admin');
    await this.gate.refresh([variantId]);
    return level;
  }

  async adjust(variantId: string, delta: number): Promise<StockView> {
    const level = await this.stockAdmin.adjust(variantId, delta);
    if (level === null) {
      throw new NotFoundException(`No stock level for variant: ${variantId}`);
    }
    this.logger.info({ variantId, delta }, 'stock adjusted by admin');
    await this.gate.refresh([variantId]);
    return level;
  }
}

import { BadRequestException, Inject, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CheckoutSagaConfig } from '../../../config/checkout-saga.config';
import { Order } from '../domain/order.entity';
import { OrderItem } from '../domain/order-item.entity';
import { MAX_QUANTITY_PER_ORDER_LINE } from '../order.constants';
import { CART_SNAPSHOT_READER, type CartSnapshotReaderPort } from './ports/cart-snapshot.port';
import { CATALOG_QUERY, type CatalogQueryPort, type OrderSkuView } from './ports/catalog-query.port';

/** The buyer's cart as an unsaved order, each line's name and price frozen as they read now. */
@Injectable()
export class CheckoutCart {
  private readonly minTotalMinor: number;

  constructor(
    @Inject(CART_SNAPSHOT_READER) private readonly cartSnapshotReader: CartSnapshotReaderPort,
    @Inject(CATALOG_QUERY) private readonly catalogQuery: CatalogQueryPort,
    config: ConfigService,
  ) {
    this.minTotalMinor = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga').minTotalMinor;
  }

  async toDraft(userId: string): Promise<Order> {
    const { currency, items } = await this.snapshot(userId);
    const draft = Order.create(userId, currency, items);
    if (draft.totalAmountMinor < this.minTotalMinor) {
      throw new UnprocessableEntityException({
        code: 'ORDER_TOTAL_TOO_LOW',
        minTotalMinor: this.minTotalMinor,
        currency,
      });
    }
    return draft;
  }

  private async snapshot(userId: string): Promise<{ currency: string; items: OrderItem[] }> {
    const lines = await this.cartSnapshotReader.getLines(userId);
    if (lines.length === 0) {
      throw new BadRequestException('Cart is empty');
    }

    const views = await this.catalogQuery.getSkuViews(lines.map((line) => line.skuId));
    const viewBySku = new Map<string, OrderSkuView>(views.map((view) => [view.skuId, view]));
    // The order's currency is the first surviving line's, walked in cart order rather than in the
    // batch read's order, which would anchor on a different line and blame a different one below.
    const currency = lines.map((line) => viewBySku.get(line.skuId)).find((v) => v != null)?.currency;
    if (!currency) {
      throw new BadRequestException('Cart items no longer exist in catalog');
    }

    const items = lines.map((line) => {
      const skuView = viewBySku.get(line.skuId);
      if (!skuView) {
        throw new BadRequestException(`SKU no longer exists in catalog: ${line.skuId}`);
      }
      // Order is the sell/commit boundary: an archived product / archived variant is not orderable,
      // even if a residual price lingers.
      if (!skuView.isActive) {
        throw new BadRequestException(`SKU is not available for order: ${line.skuId}`);
      }
      if (skuView.unitPriceMinor == null) {
        throw new BadRequestException(`SKU is not purchasable (no price): ${line.skuId}`);
      }
      // Order.create guards this too; checked here so the buyer gets a 400, not the 422 of a reused key.
      if (line.quantity > MAX_QUANTITY_PER_ORDER_LINE) {
        throw new BadRequestException(
          `Order line quantity must not exceed ${MAX_QUANTITY_PER_ORDER_LINE} per SKU: ${line.skuId}`,
        );
      }
      if (skuView.currency !== currency) {
        throw new BadRequestException('Cart mixes currencies; cannot create a single-currency order');
      }
      return OrderItem.of(line.skuId, skuView.productName, skuView.unitPriceMinor, line.quantity);
    });
    return { currency, items };
  }
}

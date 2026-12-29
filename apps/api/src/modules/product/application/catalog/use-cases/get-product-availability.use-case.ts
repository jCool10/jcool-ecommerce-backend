import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  PRODUCT_REPOSITORY,
  STOCK_AVAILABILITY,
  type ProductRepositoryPort,
  type StockAvailabilityPort,
  type VariantAvailability,
} from '../ports';

export interface ProductAvailabilityResult {
  productId: string;
  asOf: Date;
  variants: { variantId: string; availability: VariantAvailability }[];
}

@Injectable()
export class GetProductAvailabilityUseCase {
  constructor(
    @Inject(PRODUCT_REPOSITORY) private readonly productRepo: ProductRepositoryPort,
    @Inject(STOCK_AVAILABILITY) private readonly stock: StockAvailabilityPort,
  ) {}

  async execute(idOrSlug: string): Promise<ProductAvailabilityResult> {
    const product = await this.productRepo.findActiveByIdOrSlug(idOrSlug);
    if (!product) {
      throw new NotFoundException(`Product not found: ${idOrSlug}`);
    }
    if (product.variants.length === 0) return { productId: product.id, asOf: new Date(), variants: [] };

    const { asOf, levels } = await this.stock.levelsOf(product.variants.map(({ id }) => id));
    const variants = product.variants.map(({ id }) => ({ variantId: id, availability: levels.get(id) ?? 'UNKNOWN' }));
    return { productId: product.id, asOf, variants };
  }
}

import { NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { Product } from '../../../domain/catalog/entities';
import { fakeProductRepository } from '../../../testing/catalog-port.doubles';
import type { StockAvailabilityPort } from '../ports';
import { GetProductAvailabilityUseCase } from './get-product-availability.use-case';

const AS_OF = new Date('2026-08-12T09:41:00.000Z');

function productWith(variantIds: string[]): Product {
  const variants = variantIds.map((id) => ({ id, sku: `SKU-${id}`, name: id, prices: [] }));
  return new Product('p-1', 'Tee', 'tee', null, 'ACTIVE', { slug: 'c', name: 'C' }, variants, new Date(0));
}

function build(product: Product | null) {
  const levelsOf = vi.fn<StockAvailabilityPort['levelsOf']>(() =>
    Promise.resolve({ asOf: AS_OF, levels: new Map([['v-1', 'LOW_STOCK' as const]]) }),
  );
  const products = fakeProductRepository({ findActiveByIdOrSlug: () => Promise.resolve(product) });
  return { useCase: new GetProductAvailabilityUseCase(products, { levelsOf }), levelsOf };
}

describe('GetProductAvailabilityUseCase', () => {
  it('answers every variant in catalog order, one without a level as UNKNOWN', async () => {
    const { useCase } = build(productWith(['v-2', 'v-1']));

    await expect(useCase.execute('tee')).resolves.toEqual({
      productId: 'p-1',
      asOf: AS_OF,
      variants: [
        { variantId: 'v-2', availability: 'UNKNOWN' },
        { variantId: 'v-1', availability: 'LOW_STOCK' },
      ],
    });
  });

  it('404s a product that is not on sale, without asking for stock', async () => {
    const { useCase, levelsOf } = build(null);

    await expect(useCase.execute('gone')).rejects.toBeInstanceOf(NotFoundException);
    expect(levelsOf).not.toHaveBeenCalled();
  });

  it('asks for no stock when the product has no variants', async () => {
    const { useCase, levelsOf } = build(productWith([]));

    await expect(useCase.execute('tee')).resolves.toMatchObject({ productId: 'p-1', variants: [] });
    expect(levelsOf).not.toHaveBeenCalled();
  });
});

import { ApiProperty } from '@nestjs/swagger';
import type { CartView } from '../../application/cart.service';

export class CartLineResponseDto {
  @ApiProperty({ example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401', description: 'Product-variant id (SKU)' })
  skuId!: string;

  @ApiProperty({ example: 'Wireless Headphones / Black' })
  productName!: string;

  @ApiProperty({ example: 2 })
  quantity!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 199000,
    description: 'Live unit price in minor units; null if the SKU is unpriced',
  })
  unitPriceMinor!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 398000,
    description: 'unitPriceMinor × quantity; null if the SKU is unpriced',
  })
  lineTotalMinor!: number | null;

  @ApiProperty({ example: true, description: 'Product is ACTIVE and the variant is not archived' })
  isActive!: boolean;
}

export class CartResponseDto {
  @ApiProperty({ type: [CartLineResponseDto] })
  items!: CartLineResponseDto[];

  @ApiProperty({
    example: 398000,
    description:
      'Sum of live line totals (minor units). Gross of availability — inactive/archived lines are included; Order re-validates at checkout.',
  })
  subtotalMinor!: number;

  @ApiProperty({ example: 'VND' })
  currency!: string;

  static fromView(view: CartView): CartResponseDto {
    return {
      items: view.items.map((line) => ({ ...line })),
      subtotalMinor: view.subtotalMinor,
      currency: view.currency,
    };
  }
}

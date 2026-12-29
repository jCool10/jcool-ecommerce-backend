import { ApiProperty } from '@nestjs/swagger';
import { STOCK_AVAILABILITIES } from '@jcool/internal-contracts';
import type { ProductAvailabilityResult } from '../../../application/catalog/use-cases';

export class VariantAvailabilityResponseDto {
  @ApiProperty()
  variantId!: string;

  @ApiProperty({
    enum: [...STOCK_AVAILABILITIES, 'UNKNOWN'],
    description: 'UNKNOWN when stock could not be read; checkout still decides',
  })
  availability!: string;
}

export class ProductAvailabilityResponseDto {
  @ApiProperty()
  productId!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'When the levels were asked for; less than two seconds old',
  })
  asOf!: string;

  @ApiProperty({ type: [VariantAvailabilityResponseDto] })
  variants!: VariantAvailabilityResponseDto[];

  static fromResult({ productId, asOf, variants }: ProductAvailabilityResult): ProductAvailabilityResponseDto {
    return { productId, asOf: asOf.toISOString(), variants };
  }
}

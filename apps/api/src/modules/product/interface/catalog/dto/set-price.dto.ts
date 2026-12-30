import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { SALE_CURRENCY } from '../../../domain/catalog/sale-currency';

// `prices.amount_minor` is int4: capping at the column's own ceiling turns an out-of-range price
// into a 400 with a field message instead of a Postgres 22003 masked as a 500.
const MAX_AMOUNT_MINOR = 2_147_483_647;

export class SetPriceDto {
  @ApiProperty({
    example: 2490000,
    minimum: 1,
    maximum: MAX_AMOUNT_MINOR,
    description: 'Amount in minor units (integer, above zero)',
  })
  @IsInt()
  @Min(1)
  @Max(MAX_AMOUNT_MINOR)
  amountMinor!: number;

  @ApiPropertyOptional({ enum: [SALE_CURRENCY], default: SALE_CURRENCY, description: 'The only currency on sale' })
  @IsOptional()
  @IsIn([SALE_CURRENCY])
  currency?: string;
}

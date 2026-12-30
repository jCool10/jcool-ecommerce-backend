import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min, NotEquals } from 'class-validator';
import { MAX_STOCK_ON_HAND } from '../../domain/stock-limits';

/**
 * The everyday way to change stock: it adds to whatever sales have left, where a `PUT` overwrites it.
 * Not idempotent, which is why it is a POST: a client that cannot tell whether its request landed should
 * re-read the level first, and correct it with a `PUT` that carries `expectedOnHand`.
 */
export class AdjustStockDto {
  @ApiProperty({
    example: 25,
    minimum: -MAX_STOCK_ON_HAND,
    maximum: MAX_STOCK_ON_HAND,
    description: 'Signed change in units; 0 is rejected as a no-op',
  })
  @IsInt()
  @Min(-MAX_STOCK_ON_HAND)
  @Max(MAX_STOCK_ON_HAND)
  @NotEquals(0)
  delta!: number;
}

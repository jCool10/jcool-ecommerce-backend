import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, Max, Min, ValidateIf } from 'class-validator';
import { INT4_MAX, MAX_STOCK_ON_HAND } from '../../domain/stock-limits';

/** A stock count, not a goods receipt: day-to-day changes go through `adjust`, which cannot undo a sale. */
export class SetStockDto {
  @ApiProperty({
    example: 40,
    minimum: 0,
    maximum: MAX_STOCK_ON_HAND,
    description: 'Units physically on hand (integer)',
  })
  @IsInt()
  @Min(0)
  @Max(MAX_STOCK_ON_HAND)
  quantityOnHand!: number;

  // Restocks can carry a level past the ceiling an operator may set, so this one goes up to the column's.
  // Not @IsOptional: that lets null through, and null would drop the check the caller asked for.
  @ApiPropertyOptional({
    example: 36,
    minimum: 0,
    maximum: INT4_MAX,
    description:
      'The `quantityOnHand` you last read. Answers 409 and writes nothing if a sale or another admin has moved it ' +
      'since. Left out, the level is overwritten whatever it is.',
  })
  @ValidateIf((dto: SetStockDto) => dto.expectedOnHand !== undefined)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  expectedOnHand?: number;
}

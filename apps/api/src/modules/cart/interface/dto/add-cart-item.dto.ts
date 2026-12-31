import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';
import { IsEntityId } from '@jcool/platform/interface';
import { MAX_LINE_QUANTITY } from '../../cart.constants';

export class AddCartItemDto {
  @ApiProperty({ example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401', description: 'Product-variant id (SKU) to add' })
  @IsEntityId()
  skuId!: string;

  @ApiProperty({
    example: 1,
    minimum: 1,
    maximum: MAX_LINE_QUANTITY,
    description: `Units to add (integer 1..${MAX_LINE_QUANTITY}). Adds accumulate, and the line is clamped at ${MAX_LINE_QUANTITY}.`,
  })
  @IsInt()
  @Min(1)
  @Max(MAX_LINE_QUANTITY)
  quantity!: number;
}

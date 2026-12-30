import { ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { IsIn, ValidateIf } from 'class-validator';
import { PRODUCT_STATUSES, type ProductStatus } from '../../../domain/catalog/entities';
import { CreateProductDto } from './create-product.dto';

/** A `null` is refused, except in `description`, where it clears the text. */
export class UpdateProductDto extends PartialType(OmitType(CreateProductDto, ['status'] as const), {
  skipNullProperties: false,
}) {
  // Declared again because the create DTO's `@IsOptional()` would let a null through to the column.
  @ApiPropertyOptional({ enum: PRODUCT_STATUSES, description: "'ACTIVE' needs a category that is not archived" })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(PRODUCT_STATUSES)
  status?: ProductStatus;
}

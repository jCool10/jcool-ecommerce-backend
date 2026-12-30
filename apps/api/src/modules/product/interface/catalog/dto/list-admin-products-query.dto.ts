import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { IsSnowflakeId } from '@jcool/platform/interface';
import { PRODUCT_STATUSES, type ProductStatus } from '../../../domain/catalog/entities';

export class ListAdminProductsQueryDto {
  @ApiPropertyOptional({ enum: PRODUCT_STATUSES, description: 'Only products in this status' })
  @IsOptional()
  @IsIn(PRODUCT_STATUSES)
  status?: ProductStatus;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20, description: 'Items per page (max 100)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;

  @ApiPropertyOptional({
    description: '`nextCursor` from the previous page; the status filter still comes from this request',
  })
  @IsOptional()
  @IsSnowflakeId()
  cursor?: string;
}

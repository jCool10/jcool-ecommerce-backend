import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { IsEntityId } from '@jcool/platform/interface';
import { ORDER_STATUSES, type OrderStatus } from '../../domain/order-status';
import { MAX_ORDER_LIST_CURSOR_LENGTH } from '../order-list-cursor';

export class ListOrdersQueryDto {
  // No initializer and no documented default: page 1 sent beside a cursor must be told apart from page
  // left out, and a client that fills in defaults would send it.
  @ApiPropertyOptional({
    minimum: 1,
    maximum: 10_000,
    description:
      'Page (1-based, max 10000), 1 when omitted. Not allowed together with `cursor` (400 `CURSOR_WITH_PAGE`)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  // OFFSET makes Postgres walk and discard every skipped row, so a deep page is the expensive kind.
  // 10k pages × the 100-item cap is far past any real order history.
  @Max(10_000)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20, description: 'Items per page (max 100)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;

  @ApiPropertyOptional({
    maxLength: MAX_ORDER_LIST_CURSOR_LENGTH,
    description:
      'Opaque `nextCursor` from a previous page. Walks the list without a count and costs the same at any depth; the filters still come from this request. A value this API did not issue is 400 `INVALID_CURSOR`',
  })
  @IsOptional()
  @IsString()
  cursor?: string;
}

export class ListAdminOrdersQueryDto extends ListOrdersQueryDto {
  @ApiPropertyOptional({ enum: ORDER_STATUSES, description: 'Only orders in this status' })
  @IsOptional()
  @IsIn(ORDER_STATUSES)
  status?: OrderStatus;

  @ApiPropertyOptional({
    example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401',
    description: 'Only orders placed by this user',
  })
  @IsOptional()
  @IsEntityId()
  userId?: string;
}

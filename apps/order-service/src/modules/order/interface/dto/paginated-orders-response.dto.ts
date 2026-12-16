import { ApiProperty } from '@nestjs/swagger';
import type { OrderPageView } from '../../application/order-query.service';
import { encodeOrderListCursor } from '../order-list-cursor';
import { OrderResponseDto } from './order-response.dto';

const NULL_IN_CURSOR_MODE = 'null on a page read by `cursor`, which runs no count';

// Concrete rather than generic so Swagger emits a full schema without @ApiExtraModels.
export class PaginatedOrdersResponseDto {
  @ApiProperty({ type: [OrderResponseDto] })
  items!: OrderResponseDto[];

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 42,
    description: `Total matching orders; ${NULL_IN_CURSOR_MODE}`,
  })
  total!: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 1, description: `The page number; ${NULL_IN_CURSOR_MODE}` })
  page!: number | null;

  @ApiProperty({ example: 20 })
  pageSize!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 3,
    description: `Pages at this pageSize; ${NULL_IN_CURSOR_MODE}`,
  })
  totalPages!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'eyJjIjoiMjAyNi0xMi0xNlQwNTo1MTo1NC4yMDgxMjNaIiwiaSI6IjEzNzQ2NTc5NzAyMDM5NzE3OSJ9',
    description:
      'Pass as `cursor` (without `page`) for the next page, in either mode; null when this page reaches the end of the list',
  })
  nextCursor!: string | null;

  static fromPage(page: OrderPageView): PaginatedOrdersResponseDto {
    return {
      items: page.items.map((view) => OrderResponseDto.fromView(view)),
      total: page.total,
      page: page.page,
      pageSize: page.pageSize,
      totalPages: page.totalPages,
      nextCursor: page.nextCursor ? encodeOrderListCursor(page.nextCursor) : null,
    };
  }
}

import { ApiProperty } from '@nestjs/swagger';

export class CategoryListItemDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ description: 'What `categorySlug` on the product list and search takes' })
  slug!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Always a category in this list; null at the top level and when the parent is archived',
  })
  parentId!: string | null;
}

export class CategoryListResponseDto {
  @ApiProperty({ type: [CategoryListItemDto], description: 'By name' })
  items!: CategoryListItemDto[];
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { IsEntityId } from '@jcool/platform/interface';
import { NoNullByte } from './no-null-byte.decorator';
import { NotEntityId } from './not-entity-id.decorator';

// Shared by category and product slugs; uniqueness is enforced by the DB, not by this pattern.
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SLUG_MESSAGE = 'slug must be lowercase alphanumeric with single hyphens (e.g. "wireless-headphones")';

export class CreateCategoryDto {
  @ApiProperty({ example: 'Electronics', maxLength: 120 })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @NoNullByte()
  name!: string;

  @ApiProperty({ example: 'electronics', description: 'URL-safe unique slug' })
  @IsString()
  @MaxLength(140)
  @Matches(SLUG_PATTERN, { message: SLUG_MESSAGE })
  @NotEntityId()
  slug!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401',
    description: 'Parent category id, which must exist and not be archived; null for the top level',
  })
  @IsOptional()
  @IsEntityId()
  parentId?: string | null;
}

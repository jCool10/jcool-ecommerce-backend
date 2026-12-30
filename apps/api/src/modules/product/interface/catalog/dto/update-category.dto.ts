import { PartialType } from '@nestjs/swagger';
import { CreateCategoryDto } from './create-category.dto';

/**
 * Validators fire only on present fields, so an empty body is a valid no-op. A `null` counts as
 * present and is refused, except in `parentId`, where it moves the category to the top level.
 */
export class UpdateCategoryDto extends PartialType(CreateCategoryDto, { skipNullProperties: false }) {}

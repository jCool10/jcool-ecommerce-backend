import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '@jcool/platform/rbac';
import { ListCategoriesUseCase } from '../../application/catalog/use-cases';
import { CategoryListResponseDto } from './dto';

@ApiTags('catalog')
@Controller('categories')
export class CategoryController {
  constructor(private readonly listCategories: ListCategoriesUseCase) {}

  @Public()
  @Get()
  @ApiOkResponse({ type: CategoryListResponseDto, description: 'Every category that is not archived' })
  async list(): Promise<CategoryListResponseDto> {
    return { items: await this.listCategories.execute() };
  }
}

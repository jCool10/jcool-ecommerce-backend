import { Inject, Injectable } from '@nestjs/common';
import { type CategoryView, PRODUCT_REPOSITORY, type ProductRepositoryPort } from '../ports';

@Injectable()
export class ListCategoriesUseCase {
  constructor(@Inject(PRODUCT_REPOSITORY) private readonly productRepo: ProductRepositoryPort) {}

  execute(): Promise<CategoryView[]> {
    return this.productRepo.findActiveCategories();
  }
}

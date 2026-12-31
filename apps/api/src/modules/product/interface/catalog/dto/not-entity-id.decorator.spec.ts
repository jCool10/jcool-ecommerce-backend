import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateCategoryDto } from './create-category.dto';
import { CreateProductDto } from './create-product.dto';
import { UpdateCategoryDto } from './update-category.dto';
import { UpdateProductDto } from './update-product.dto';

const ID = '01a2ba95-d0b7-7450-b3d4-8a7aea122401';

const BODIES: [string, new () => object, Record<string, unknown>][] = [
  ['a new category', CreateCategoryDto, { name: 'ok' }],
  ['a new product', CreateProductDto, { name: 'ok', categoryId: ID }],
  ['a category edit', UpdateCategoryDto, {}],
  ['a product edit', UpdateProductDto, {}],
];

describe('NotEntityId', () => {
  it.each(BODIES)('refuses the slug of %s only when it is shaped like an id', (_case, cls, body) => {
    const failed = (slug: string) => validateSync(plainToInstance(cls, { ...body, slug })).map((e) => e.property);

    expect(failed(ID)).toEqual(['slug']);
    expect(failed(ID.replaceAll('-', ''))).toEqual([]);
    expect(failed('wireless-headphones')).toEqual([]);
  });
});

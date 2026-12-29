import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiNotFoundResponse, ApiOkResponse, ApiParam, ApiTags } from '@nestjs/swagger';
import { Public } from '@jcool/platform/rbac';
import {
  GetProductAvailabilityUseCase,
  GetProductDetailUseCase,
  ListProductsUseCase,
  SearchProductsUseCase,
} from '../../application/catalog/use-cases';
import {
  ListProductsQueryDto,
  PaginatedProductsResponseDto,
  ProductAvailabilityResponseDto,
  ProductResponseDto,
  ProductSearchResponseDto,
  SearchHitDto,
  SearchProductsQueryDto,
} from './dto';
import { ParseProductIdOrSlugPipe } from './parse-product-id-or-slug.pipe';

/** `@Public()` is applied per handler, so any future write handler here defaults to protected. */
@ApiTags('catalog')
@Controller('products')
export class CatalogController {
  constructor(
    private readonly listProducts: ListProductsUseCase,
    private readonly getProductDetail: GetProductDetailUseCase,
    private readonly getProductAvailability: GetProductAvailabilityUseCase,
    private readonly searchProducts: SearchProductsUseCase,
  ) {}

  @Public()
  @Get()
  @ApiOkResponse({ type: PaginatedProductsResponseDto })
  async list(@Query() query: ListProductsQueryDto): Promise<PaginatedProductsResponseDto> {
    const result = await this.listProducts.execute({
      page: query.page,
      pageSize: query.pageSize,
      categorySlug: query.categorySlug,
      q: query.q,
    });
    return {
      items: result.items.map((product) => ProductResponseDto.fromEntity(product, result.imageUrls)),
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
      totalPages: result.totalPages,
    };
  }

  // Declared before `:idOrSlug`: routes match in declaration order, so the param route below would
  // otherwise claim this path and answer with a 404 for a product slugged "search".
  @Public()
  @Get('search')
  @ApiOkResponse({ type: ProductSearchResponseDto })
  async search(@Query() query: SearchProductsQueryDto): Promise<ProductSearchResponseDto> {
    const result = await this.searchProducts.execute({
      q: query.q,
      page: query.page,
      pageSize: query.pageSize,
      categorySlug: query.categorySlug,
    });
    return {
      items: result.items.map((hit) => SearchHitDto.fromHit(hit)),
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
      totalPages: result.totalPages,
    };
  }

  @Public()
  @Get(':idOrSlug')
  @ApiParam({ name: 'idOrSlug', description: 'Product id (decimal string) or slug' })
  @ApiOkResponse({ type: ProductResponseDto })
  @ApiNotFoundResponse({ description: 'Product not found or not ACTIVE' })
  async detail(@Param('idOrSlug', ParseProductIdOrSlugPipe) idOrSlug: string): Promise<ProductResponseDto> {
    const { product, imageUrls } = await this.getProductDetail.execute(idOrSlug);
    return ProductResponseDto.fromEntity(product, imageUrls);
  }

  // Its own route: the product is cached for a minute, stock for a second, and an inventory outage
  // must not take the product page with it.
  @Public()
  @Get(':idOrSlug/availability')
  @ApiParam({ name: 'idOrSlug', description: 'Product id (decimal string) or slug' })
  @ApiOkResponse({ type: ProductAvailabilityResponseDto })
  @ApiNotFoundResponse({ description: 'Product not found or not ACTIVE' })
  async availability(
    @Param('idOrSlug', ParseProductIdOrSlugPipe) idOrSlug: string,
  ): Promise<ProductAvailabilityResponseDto> {
    return ProductAvailabilityResponseDto.fromResult(await this.getProductAvailability.execute(idOrSlug));
  }
}

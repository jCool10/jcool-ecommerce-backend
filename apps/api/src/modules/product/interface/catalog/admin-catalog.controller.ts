import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Role, Roles } from '@jcool/platform/rbac';
import { ParseSnowflakeIdPipe } from '@jcool/platform/interface';
import { CatalogAdminService } from '../../application/catalog/services/catalog-admin.service';
import {
  AdminCategoryResponseDto,
  AdminPriceResponseDto,
  AdminProductImageResponseDto,
  AdminProductPageResponseDto,
  AdminProductResponseDto,
  AdminSkuResponseDto,
  AttachProductImageDto,
  CreateCategoryDto,
  CreateProductDto,
  CreateSkuDto,
  ListAdminProductsQueryDto,
  ReorderProductImagesDto,
  SetPriceDto,
  UpdateCategoryDto,
  UpdateProductDto,
  UpdateSkuDto,
} from './dto';

/** DELETE here is a soft-delete that echoes the archived resource (200, not 204). */
@ApiTags('admin-catalog')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing, expired, or invalid access token' })
@ApiForbiddenResponse({ description: 'Authenticated but not an admin' })
@ApiBadRequestResponse({ description: 'Malformed id or invalid body' })
@Roles(Role.Admin)
@Controller('admin')
export class AdminCatalogController {
  constructor(private readonly catalogAdminService: CatalogAdminService) {}

  @Post('categories')
  @ApiCreatedResponse({ type: AdminCategoryResponseDto })
  @ApiNotFoundResponse({ description: 'Parent category not found' })
  @ApiConflictResponse({ description: 'Slug already exists' })
  async createCategory(@Body() dto: CreateCategoryDto): Promise<AdminCategoryResponseDto> {
    return AdminCategoryResponseDto.fromEntity(await this.catalogAdminService.createCategory(dto));
  }

  @Patch('categories/:id')
  @ApiOkResponse({ type: AdminCategoryResponseDto })
  @ApiNotFoundResponse({ description: 'Category or its new parent not found' })
  @ApiConflictResponse({ description: 'Slug already exists, or the move would put the category under itself' })
  async updateCategory(
    @Param('id', ParseSnowflakeIdPipe) id: string,
    @Body() dto: UpdateCategoryDto,
  ): Promise<AdminCategoryResponseDto> {
    return AdminCategoryResponseDto.fromEntity(await this.catalogAdminService.updateCategory(id, dto));
  }

  @Delete('categories/:id')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: AdminCategoryResponseDto, description: 'Category archived (soft-delete)' })
  @ApiNotFoundResponse({ description: 'Category not found' })
  @ApiConflictResponse({ description: 'Category still has active products' })
  async deleteCategory(@Param('id', ParseSnowflakeIdPipe) id: string): Promise<AdminCategoryResponseDto> {
    return AdminCategoryResponseDto.fromEntity(await this.catalogAdminService.archiveCategory(id));
  }

  @Post('categories/:id/unarchive')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: AdminCategoryResponseDto, description: 'Category back in the catalog; idempotent' })
  @ApiNotFoundResponse({ description: 'Category not found' })
  async unarchiveCategory(@Param('id', ParseSnowflakeIdPipe) id: string): Promise<AdminCategoryResponseDto> {
    return AdminCategoryResponseDto.fromEntity(await this.catalogAdminService.unarchiveCategory(id));
  }

  @Get('products')
  @ApiOkResponse({ type: AdminProductPageResponseDto, description: 'Products in every status, newest first' })
  async listProducts(@Query() query: ListAdminProductsQueryDto): Promise<AdminProductPageResponseDto> {
    return AdminProductPageResponseDto.fromPage(await this.catalogAdminService.listProducts(query));
  }

  @Post('products')
  @ApiCreatedResponse({ type: AdminProductResponseDto })
  @ApiNotFoundResponse({ description: 'Category not found' })
  @ApiConflictResponse({ description: 'Slug already exists' })
  async createProduct(@Body() dto: CreateProductDto): Promise<AdminProductResponseDto> {
    return AdminProductResponseDto.fromEntity(await this.catalogAdminService.createProduct(dto));
  }

  @Patch('products/:id')
  @ApiOkResponse({ type: AdminProductResponseDto })
  @ApiNotFoundResponse({ description: 'Product or referenced category not found' })
  @ApiConflictResponse({ description: 'Slug already exists, or activating a product whose category is archived' })
  async updateProduct(
    @Param('id', ParseSnowflakeIdPipe) id: string,
    @Body() dto: UpdateProductDto,
  ): Promise<AdminProductResponseDto> {
    return AdminProductResponseDto.fromEntity(await this.catalogAdminService.updateProduct(id, dto));
  }

  @Delete('products/:id')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: AdminProductResponseDto, description: 'Product archived (soft-delete)' })
  @ApiNotFoundResponse({ description: 'Product not found' })
  async deleteProduct(@Param('id', ParseSnowflakeIdPipe) id: string): Promise<AdminProductResponseDto> {
    return AdminProductResponseDto.fromEntity(await this.catalogAdminService.archiveProduct(id));
  }

  @Post('products/:productId/skus')
  @ApiCreatedResponse({ type: AdminSkuResponseDto })
  @ApiNotFoundResponse({ description: 'Product not found' })
  @ApiConflictResponse({ description: 'SKU code already exists' })
  async createSku(
    @Param('productId', ParseSnowflakeIdPipe) productId: string,
    @Body() dto: CreateSkuDto,
  ): Promise<AdminSkuResponseDto> {
    return AdminSkuResponseDto.fromEntity(await this.catalogAdminService.createSku(productId, dto));
  }

  @Patch('skus/:id')
  @ApiOkResponse({ type: AdminSkuResponseDto })
  @ApiNotFoundResponse({ description: 'SKU not found' })
  @ApiConflictResponse({ description: 'SKU code already exists' })
  async updateSku(
    @Param('id', ParseSnowflakeIdPipe) id: string,
    @Body() dto: UpdateSkuDto,
  ): Promise<AdminSkuResponseDto> {
    return AdminSkuResponseDto.fromEntity(await this.catalogAdminService.updateSku(id, dto));
  }

  @Delete('skus/:id')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: AdminSkuResponseDto, description: 'SKU archived (soft-delete)' })
  @ApiNotFoundResponse({ description: 'SKU not found' })
  async deleteSku(@Param('id', ParseSnowflakeIdPipe) id: string): Promise<AdminSkuResponseDto> {
    return AdminSkuResponseDto.fromEntity(await this.catalogAdminService.archiveSku(id));
  }

  @Post('skus/:id/unarchive')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: AdminSkuResponseDto, description: 'SKU back in the catalog; idempotent' })
  @ApiNotFoundResponse({ description: 'SKU not found' })
  async unarchiveSku(@Param('id', ParseSnowflakeIdPipe) id: string): Promise<AdminSkuResponseDto> {
    return AdminSkuResponseDto.fromEntity(await this.catalogAdminService.unarchiveSku(id));
  }

  @Get('products/:productId/images')
  @ApiOkResponse({ type: [AdminProductImageResponseDto] })
  @ApiNotFoundResponse({ description: 'Product not found' })
  async listProductImages(
    @Param('productId', ParseSnowflakeIdPipe) productId: string,
  ): Promise<AdminProductImageResponseDto[]> {
    const images = await this.catalogAdminService.listProductImages(productId);
    return images.map((image) => AdminProductImageResponseDto.fromEntity(image));
  }

  @Post('products/:productId/images')
  @ApiCreatedResponse({ type: AdminProductImageResponseDto })
  @ApiNotFoundResponse({ description: 'Product not found' })
  @ApiConflictResponse({ description: 'Asset already attached, or not in a state that can be attached' })
  async attachProductImage(
    @Param('productId', ParseSnowflakeIdPipe) productId: string,
    @Body() dto: AttachProductImageDto,
  ): Promise<AdminProductImageResponseDto> {
    return AdminProductImageResponseDto.fromEntity(await this.catalogAdminService.attachProductImage(productId, dto));
  }

  // Unlike the archives above, this one is a hard delete of the link row: the asset itself survives
  // as DETACHED until a sweep reclaims it.
  @Delete('products/:productId/images/:imageId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Image detached; the asset becomes reclaimable' })
  @ApiNotFoundResponse({ description: 'Image not found on that product' })
  async detachProductImage(
    @Param('productId', ParseSnowflakeIdPipe) productId: string,
    @Param('imageId', ParseSnowflakeIdPipe) imageId: string,
  ): Promise<void> {
    await this.catalogAdminService.detachProductImage(productId, imageId);
  }

  @Patch('products/:productId/images')
  @ApiOkResponse({ type: [AdminProductImageResponseDto], description: 'Images in their new order' })
  @ApiNotFoundResponse({ description: 'Product not found' })
  @ApiConflictResponse({ description: 'The order must list every image on the product exactly once' })
  async reorderProductImages(
    @Param('productId', ParseSnowflakeIdPipe) productId: string,
    @Body() dto: ReorderProductImagesDto,
  ): Promise<AdminProductImageResponseDto[]> {
    const images = await this.catalogAdminService.reorderProductImages(productId, dto.imageIds);
    return images.map((image) => AdminProductImageResponseDto.fromEntity(image));
  }

  @Put('skus/:skuId/price')
  @ApiOkResponse({ type: AdminPriceResponseDto, description: 'Price set or replaced (upsert per currency)' })
  @ApiNotFoundResponse({ description: 'SKU not found' })
  async setPrice(
    @Param('skuId', ParseSnowflakeIdPipe) skuId: string,
    @Body() dto: SetPriceDto,
  ): Promise<AdminPriceResponseDto> {
    return AdminPriceResponseDto.fromEntity(await this.catalogAdminService.setPrice(skuId, dto));
  }
}

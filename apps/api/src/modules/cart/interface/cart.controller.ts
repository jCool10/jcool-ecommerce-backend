import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentUser, type AuthenticatedUser } from '@jcool/platform/rbac';
import { ParseEntityIdPipe } from '@jcool/platform/interface';
import { CartService } from '../application/cart.service';
import { AddCartItemDto } from './dto/add-cart-item.dto';
import { CartResponseDto } from './dto/cart-response.dto';
import { UpdateCartItemDto } from './dto/update-cart-item.dto';

/**
 * The global JwtAuthGuard protects the whole controller — no `@Public()`. Cart is per-user: the id
 * comes from the token, never the request body, so one user can't touch another's cart.
 */
@ApiTags('cart')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing, expired, or invalid access token' })
@Controller('cart')
export class CartController {
  constructor(private readonly cartService: CartService) {}

  @Get()
  @ApiOkResponse({ type: CartResponseDto })
  async view(@CurrentUser() user: AuthenticatedUser): Promise<CartResponseDto> {
    return CartResponseDto.fromView(await this.cartService.view(user.userId));
  }

  @Post('items')
  @HttpCode(HttpStatus.OK) // Upsert into the existing cart resource → 200 + state, not 201.
  @ApiOkResponse({ type: CartResponseDto })
  @ApiNotFoundResponse({ description: 'SKU not found in catalog' })
  async addItem(@CurrentUser() user: AuthenticatedUser, @Body() dto: AddCartItemDto): Promise<CartResponseDto> {
    return CartResponseDto.fromView(await this.cartService.addItem(user.userId, dto.skuId, dto.quantity));
  }

  @Patch('items/:skuId')
  @ApiParam({ name: 'skuId', example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401', description: 'Product-variant id (SKU)' })
  @ApiOkResponse({ type: CartResponseDto })
  @ApiNotFoundResponse({ description: 'SKU is not in the cart' })
  async setItemQuantity(
    @CurrentUser() user: AuthenticatedUser,
    @Param('skuId', ParseEntityIdPipe) skuId: string,
    @Body() dto: UpdateCartItemDto,
  ): Promise<CartResponseDto> {
    return CartResponseDto.fromView(await this.cartService.setItemQuantity(user.userId, skuId, dto.quantity));
  }

  @Delete('items/:skuId')
  @ApiParam({ name: 'skuId', example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401', description: 'Product-variant id (SKU)' })
  @ApiOkResponse({ type: CartResponseDto })
  async removeItem(
    @CurrentUser() user: AuthenticatedUser,
    @Param('skuId', ParseEntityIdPipe) skuId: string,
  ): Promise<CartResponseDto> {
    return CartResponseDto.fromView(await this.cartService.removeItem(user.userId, skuId));
  }

  @Delete()
  @ApiOkResponse({ type: CartResponseDto })
  async clear(@CurrentUser() user: AuthenticatedUser): Promise<CartResponseDto> {
    return CartResponseDto.fromView(await this.cartService.clear(user.userId));
  }
}

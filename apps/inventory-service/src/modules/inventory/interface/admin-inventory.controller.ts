import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Role, Roles } from '@jcool/platform/rbac';
import { ParseEntityIdPipe } from '@jcool/platform/interface';
import { StockAdminService } from '../application/stock-admin.service';
import { AdjustStockDto, SetStockDto, StockLevelResponseDto } from './dto';

/**
 * Stock's only HTTP surface, and it is operator-facing: customers reach stock through Order,
 * which holds it inside the checkout transaction. Writes answer 409 rather than 500 when the result
 * would break a database invariant, because that is a fact about current stock, not a malformed
 * request.
 */
@ApiTags('admin-inventory')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing, expired, or invalid access token' })
@ApiForbiddenResponse({ description: 'Authenticated but not an admin' })
@ApiBadRequestResponse({ description: 'Malformed variant id or invalid body' })
@Roles(Role.Admin)
@Controller('admin/inventory')
export class AdminInventoryController {
  constructor(private readonly stockAdminService: StockAdminService) {}

  @Get(':variantId')
  @ApiParam({ name: 'variantId', example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401' })
  @ApiOkResponse({ type: StockLevelResponseDto })
  @ApiNotFoundResponse({ description: 'This SKU has no stock level yet' })
  async getLevel(@Param('variantId', ParseEntityIdPipe) variantId: string): Promise<StockLevelResponseDto> {
    return StockLevelResponseDto.fromView(variantId, await this.stockAdminService.getLevel(variantId));
  }

  @Put(':variantId')
  @ApiParam({ name: 'variantId', example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401' })
  @ApiOkResponse({ type: StockLevelResponseDto })
  @ApiConflictResponse({
    description: 'The new level is below the quantity currently reserved, or the level is not `expectedOnHand`',
  })
  async setOnHand(
    @Param('variantId', ParseEntityIdPipe) variantId: string,
    @Body() dto: SetStockDto,
  ): Promise<StockLevelResponseDto> {
    return StockLevelResponseDto.fromView(
      variantId,
      await this.stockAdminService.setOnHand(variantId, dto.quantityOnHand, dto.expectedOnHand),
    );
  }

  @Post(':variantId/adjust')
  // A POST that mutates an existing level rather than creating a resource — 200 with the new level,
  // not 201 with nothing to point at.
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'variantId', example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401' })
  @ApiOkResponse({ type: StockLevelResponseDto })
  @ApiNotFoundResponse({ description: 'This SKU has no stock level to adjust — set one first' })
  @ApiConflictResponse({ description: 'The adjustment would push stock below zero or below what is reserved' })
  async adjust(
    @Param('variantId', ParseEntityIdPipe) variantId: string,
    @Body() dto: AdjustStockDto,
  ): Promise<StockLevelResponseDto> {
    return StockLevelResponseDto.fromView(variantId, await this.stockAdminService.adjust(variantId, dto.delta));
  }
}

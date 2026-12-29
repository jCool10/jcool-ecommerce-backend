import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { type AvailabilityResponse, STOCK_PREFIX } from '@jcool/internal-contracts';
import { CallerTokenGuard, InternalCallers } from '@jcool/platform/internal-api';
import { Public } from '@jcool/platform/rbac';
import { ACCOUNT_THROTTLER, DEFAULT_THROTTLER } from '@jcool/platform/throttler';
import { StockAvailabilityService } from '../../application/stock-availability.service';
import { AvailabilityDto } from './dto';

/** What the storefront may show. Unthrottled and `@Public` for the reasons ReservationsController gives. */
@ApiExcludeController()
@Public()
@SkipThrottle({ [DEFAULT_THROTTLER]: true, [ACCOUNT_THROTTLER]: true })
@UseGuards(CallerTokenGuard)
@InternalCallers('api')
@Controller(STOCK_PREFIX)
export class AvailabilityController {
  constructor(private readonly availability: StockAvailabilityService) {}

  @Post('availability')
  @HttpCode(HttpStatus.OK)
  async levels(@Body() { variantIds }: AvailabilityDto): Promise<AvailabilityResponse> {
    return { levels: Object.fromEntries(await this.availability.levelsOf(variantIds)) };
  }
}

import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { type GateAdmitResponse, STOCK_GATE_PREFIX } from '@jcool/internal-contracts';
import { CallerTokenGuard, InternalCallers } from '@jcool/platform/internal-api';
import { Public } from '@jcool/platform/rbac';
import { ACCOUNT_THROTTLER, DEFAULT_THROTTLER } from '@jcool/platform/throttler';
import { StockGateService } from '../../application/stock-gate.service';
import { GateAdmitDto, GateCancelDto } from './dto';

/** Asked before an order is written. Unthrottled and `@Public` for the reasons ReservationsController gives. */
@ApiExcludeController()
@Public()
@SkipThrottle({ [DEFAULT_THROTTLER]: true, [ACCOUNT_THROTTLER]: true })
@UseGuards(CallerTokenGuard)
@InternalCallers('order-service')
@Controller(STOCK_GATE_PREFIX)
export class StockGateController {
  constructor(private readonly gate: StockGateService) {}

  @Post('admit')
  @HttpCode(HttpStatus.OK)
  admit(@Body() { audit, ...admission }: GateAdmitDto): Promise<GateAdmitResponse> {
    return this.gate.admit(admission, audit);
  }

  @Post('cancel')
  @HttpCode(HttpStatus.NO_CONTENT)
  cancel(@Body() { orderId }: GateCancelDto): Promise<void> {
    return this.gate.cancel(orderId);
  }
}

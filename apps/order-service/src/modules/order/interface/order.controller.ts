import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import {
  CHECKOUT_STATUS_THROTTLE,
  ORDER_THROTTLE,
  PAYMENT_SESSION_THROTTLE,
  UserThrottlerGuard,
} from '@jcool/platform/throttler';
import { CurrentUser, type AuthenticatedUser } from '@jcool/platform/rbac';
import { ParseEntityIdPipe } from '@jcool/platform/interface';
import { CancelOrderUseCase, CheckoutOrderUseCase, PayOrderUseCase } from '../application/use-cases';
import { CheckoutIntakeQueryService } from '../application/checkout-intake-query.service';
import { OrderQueryService } from '../application/order-query.service';
import { CheckoutIntakeInterceptor } from './checkout-intake.interceptor';
import { ApiCheckoutUnavailableResponse, CheckoutUnavailableFilter } from './checkout-unavailable.filter';
import { CheckoutIntakeResponseDto } from './dto/checkout-intake-response.dto';
import { CreatePaymentSessionResponseDto } from './dto/create-payment-session.response.dto';
import { ListOrdersQueryDto } from './dto/list-orders-query.dto';
import { CheckoutRateInterceptor } from './checkout-rate.interceptor';
import { OrderResponseDto } from './dto/order-response.dto';
import { PaginatedOrdersResponseDto } from './dto/paginated-orders-response.dto';
import { IdempotencyInterceptor } from './idempotency.interceptor';
import { ORDER_LIST_MODES, toOrderListQuery } from './order-list-cursor';
import { RequireIdempotencyKeyGuard } from './require-idempotency-key.guard';

// The global JwtAuthGuard protects every route here — nothing is marked `@Public()`, and the user
// id comes from the token, never from the request.
@ApiTags('orders')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing, expired, or invalid access token' })
@UseFilters(CheckoutUnavailableFilter)
@Controller('orders')
export class OrderController {
  constructor(
    private readonly checkoutOrder: CheckoutOrderUseCase,
    private readonly payOrder: PayOrderUseCase,
    private readonly cancelOrder: CancelOrderUseCase,
    private readonly orderQueryService: OrderQueryService,
    private readonly checkoutIntakes: CheckoutIntakeQueryService,
  ) {}

  @Post()
  // The per-user tier needs the id from the token, so it can only run here, after the global
  // authentication guard — a 429 still costs the token checks. Listed ahead of the idempotency
  // guard so a caller hammering checkout is shed before a key is claimed for it.
  @Throttle(ORDER_THROTTLE)
  @UseGuards(UserThrottlerGuard, RequireIdempotencyKeyGuard)
  @UseInterceptors(CheckoutIntakeInterceptor, CheckoutRateInterceptor, IdempotencyInterceptor)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description:
      'Client-generated UUID; retrying with the same value replays the first result instead of creating a second order.',
  })
  @ApiHeader({
    name: 'Prefer',
    required: false,
    description:
      '`respond-async`: queue the checkout and answer 202 at once. The server may ignore it and answer 201, so handle both.',
  })
  @ApiCreatedResponse({ type: OrderResponseDto })
  @ApiAcceptedResponse({
    type: CheckoutIntakeResponseDto,
    description:
      'Queued; follow it at `Location`. Any request with the key of a queued checkout answers this, with its current state',
    headers: {
      Location: { description: 'Where the queued checkout can be read', schema: { type: 'string' } },
      'Preference-Applied': { description: '`respond-async`, when it was asked for', schema: { type: 'string' } },
    },
  })
  @ApiBadRequestResponse({ description: 'Missing/invalid Idempotency-Key, or empty/unpurchasable cart' })
  @ApiConflictResponse({ description: 'Idempotency-Key already in progress, or insufficient stock' })
  @ApiUnprocessableEntityResponse({
    description:
      'Idempotency-Key reused with a different request, or a total under the shop minimum (`message: { code: "ORDER_TOTAL_TOO_LOW", minTotalMinor, currency }`)',
  })
  @ApiCheckoutUnavailableResponse('Stock could not be confirmed in time; retry with the same Idempotency-Key')
  // `@Res()` without passthrough: Nest would otherwise reset the 202 of a queued checkout to 201.
  async create(@CurrentUser() user: AuthenticatedUser, @Res() res: Response): Promise<void> {
    res.status(HttpStatus.CREATED).json(OrderResponseDto.fromView(await this.checkoutOrder.execute(user.userId)));
  }

  @Get('checkouts/:id')
  @Throttle(CHECKOUT_STATUS_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  @ApiOperation({ summary: 'Where a queued checkout stands' })
  @ApiParam({ name: 'id', example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401' })
  @ApiOkResponse({ type: CheckoutIntakeResponseDto })
  @ApiNotFoundResponse({ description: 'Checkout not found, or not yours' })
  async getCheckout(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseEntityIdPipe) id: string,
  ): Promise<CheckoutIntakeResponseDto> {
    return CheckoutIntakeResponseDto.fromView(await this.checkoutIntakes.getOne(user.userId, id));
  }

  @Get()
  @ApiOkResponse({ type: PaginatedOrdersResponseDto, description: ORDER_LIST_MODES })
  @ApiBadRequestResponse({ description: 'Invalid query, `INVALID_CURSOR`, or `CURSOR_WITH_PAGE`' })
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListOrdersQueryDto,
  ): Promise<PaginatedOrdersResponseDto> {
    return PaginatedOrdersResponseDto.fromPage(await this.orderQueryService.list(user.userId, toOrderListQuery(query)));
  }

  @Post(':id/pay')
  // Each attempt can open a session at the gateway, so this is throttled per authenticated user as
  // well as per IP: one account can't turn a retry loop into outbound load we pay for.
  @Throttle(PAYMENT_SESSION_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  @ApiParam({ name: 'id', example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401', description: 'Order id to pay' })
  // Also 201 when a still-open session is handed back. Responses as documented before the route
  // moved here, so the published contract does not change.
  @ApiCreatedResponse({ type: CreatePaymentSessionResponseDto })
  @ApiNotFoundResponse({ description: 'Order not found (or not owned by the caller)' })
  @ApiConflictResponse({ description: 'Order is not PENDING, or its payment window is too short for a new session' })
  @ApiUnprocessableEntityResponse({
    description: 'The provider will never take this charge (`message: { code: "PAYMENT_REFUSED", reason }`)',
  })
  async pay(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseEntityIdPipe) id: string,
  ): Promise<CreatePaymentSessionResponseDto> {
    return CreatePaymentSessionResponseDto.from(await this.payOrder.execute(id, user.userId));
  }

  @Post(':id/cancel')
  // Same per-user tier as checkout: each cancel ends in calls out to the gateway. No
  // Idempotency-Key — re-cancelling already answers 200, so there is nothing for a key to protect.
  @Throttle(ORDER_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'id', example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401' })
  @ApiOkResponse({ type: OrderResponseDto })
  @ApiNotFoundResponse({ description: 'Order not found, or not yours' })
  @ApiConflictResponse({ description: 'Order has already settled and can no longer be cancelled' })
  @ApiCheckoutUnavailableResponse('The cancel could not be confirmed in time; retry')
  async cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseEntityIdPipe) id: string,
  ): Promise<OrderResponseDto> {
    return OrderResponseDto.fromView(await this.cancelOrder.cancelOwn(id, user.userId));
  }

  @Get(':id')
  @ApiParam({ name: 'id', example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401' })
  @ApiOkResponse({ type: OrderResponseDto })
  @ApiNotFoundResponse({ description: 'Order not found' })
  async getOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseEntityIdPipe) id: string,
  ): Promise<OrderResponseDto> {
    return OrderResponseDto.fromView(await this.orderQueryService.getOne(user.userId, id));
  }
}

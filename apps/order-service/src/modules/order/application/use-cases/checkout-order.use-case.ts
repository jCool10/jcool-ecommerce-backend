import { ConflictException, HttpStatus, Inject, Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
import type { CheckoutSagaConfig } from '../../../../config/checkout-saga.config';
import { getIdempotencyContext, type IdempotencyContext } from '../../../../shared/idempotency';
import { ID_GENERATOR, type IdGeneratorPort } from '../../../../shared/identity/id-generator.port';
import { MAX_PENDING_ORDERS_PER_USER } from '../../order.constants';
import type { ReserveOutcome } from '../../domain/checkout-saga';
import type { Order } from '../../domain/order.entity';
import { CheckoutCart } from '../checkout-cart';
import { CheckoutStockGate } from '../checkout-stock-gate';
import { CheckoutUnavailableError } from '../checkout-unavailable.error';
import { OrderPlacer, type Placement } from '../order-placer';
import { CHECKOUT_RATE_LIMIT, type CheckoutRateLimitPort } from '../ports/checkout-rate-limit.port';
import { IDEMPOTENCY_STORE, type IdempotencyStorePort } from '../ports/idempotency-store.port';
import {
  CheckoutKeyQueuedError,
  ORDER_REPOSITORY,
  TooManyPendingOrdersError,
  type CreateReservingInput,
  type OrderRepositoryPort,
  type ReservingCreateResult,
} from '../ports/order-repository.port';
import type { StockGateDecision } from '../ports/stock-gate.port';
import { toView, type OrderView } from '../order-view.mapper';
import { tooManyPendingOrders } from '../too-many-pending-orders';

const LOG_CONTEXT = 'CheckoutOrder';

/**
 * Writes the order RESERVING (tx A), then lets the saga's Try decide it. A held order is answered as
 * PENDING; the saga's own transaction already froze the idempotency key with the same body. Anything
 * without a definite answer is a 503 the client retries under the same key, which lands on the same
 * order and the same Try.
 */
@Injectable()
export class CheckoutOrderUseCase {
  private readonly paymentDeadlineMs: number;

  constructor(
    @Inject(ORDER_REPOSITORY) private readonly orderRepo: OrderRepositoryPort,
    private readonly cart: CheckoutCart,
    private readonly placer: OrderPlacer,
    @Inject(IDEMPOTENCY_STORE) private readonly idempotencyStore: IdempotencyStorePort,
    private readonly gate: CheckoutStockGate,
    @Inject(CHECKOUT_RATE_LIMIT) private readonly rateLimit: CheckoutRateLimitPort,
    @Inject(ID_GENERATOR) private readonly idGenerator: IdGeneratorPort,
    config: ConfigService,
    private readonly cls: ClsService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
    this.paymentDeadlineMs = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga').paymentDeadlineSec * 1000;
  }

  async execute(userId: string): Promise<OrderView> {
    const idempotency = getIdempotencyContext(this.cls);
    if (!idempotency) {
      // POST /orders always runs behind the idempotency guard + interceptor. Without the key a retry
      // could not find this order again and would place a second one.
      throw new InternalServerErrorException('Missing idempotency context for checkout');
    }

    // A retry must reach the order it already placed, whatever became of the cart and its prices since;
    // and the gate could refuse it over that order's own unit.
    const earlier = await this.orderRepo.findByIdempotencyKey(userId, idempotency.key);
    if (earlier) {
      return this.settle({ created: false, order: earlier }, idempotency);
    }

    const cart = await this.cart.toDraft(userId);
    const now = new Date();
    const draft = cart.reserve(now, new Date(now.getTime() + this.paymentDeadlineMs));
    // First, so a user at the cap takes neither a turn of the rate nor a place at the gate from another buyer.
    const inFlight = await this.orderRepo.countInFlight(userId);
    if (inFlight >= MAX_PENDING_ORDERS_PER_USER) {
      throw this.tooManyPending(userId, inFlight);
    }
    if (this.gate.active) {
      return this.placeThroughGate(draft, idempotency, inFlight);
    }
    return this.settle(await this.createReserving({ order: draft, idempotencyKey: idempotency.key }), idempotency);
  }

  private async placeThroughGate(draft: Order, idempotency: IdempotencyContext, inFlight: number): Promise<OrderView> {
    const ids = await this.idGenerator.mint(1 + draft.items.length);
    const [orderId] = ids;
    const decision = await this.gate.admit(orderId, draft);
    if (this.gate.enforced && decision === 'SOLD_OUT') {
      this.logger.info({ userId: draft.userId }, 'checkout refused by the stock gate: insufficient stock');
      throw new ConflictException('Insufficient stock');
    }
    if (this.gate.enforced && decision === 'USER_LIMIT') {
      throw this.tooManyPending(draft.userId, inFlight);
    }

    let held = false;
    try {
      const placed = await this.createReserving({ order: draft, idempotencyKey: idempotency.key, ids });
      const view = await this.settle(placed, idempotency, decision);
      held = placed.created;
      return view;
    } finally {
      // However it ended without a hold, the place goes to the next buyer now rather than when it lapses.
      if (!held) await this.gate.cancel(orderId);
    }
  }

  private async settle(
    written: ReservingCreateResult,
    idempotency: IdempotencyContext,
    decision?: StockGateDecision,
  ): Promise<OrderView> {
    let outcome: ReserveOutcome | null = null;
    let placement: Placement;
    try {
      placement = await this.placer.place(written);
      outcome = placement.outcome;
    } finally {
      if (written.created && decision) this.gate.recordOutcome(decision, outcome);
    }

    switch (placement.kind) {
      case 'refused':
        throw new ConflictException('Insufficient stock');
      case 'unanswered':
        throw new CheckoutUnavailableError(placement.orderId, placement.reason, { cause: placement.cause });
      case 'held-before':
        // An earlier attempt under this key got past the Try (its 503 was lost, or its row reclaimed).
        this.logger.warn(
          { orderId: placement.order.id, status: placement.order.status },
          'checkout key already placed an order, replaying it',
        );
        return this.freeze(placement.order, idempotency);
      case 'held':
        // tx B froze the key only if it still held the row this request now holds; freeze it again.
        return written.created ? toView(placement.order) : this.freeze(placement.order, idempotency);
    }
  }

  private async createReserving(input: CreateReservingInput): Promise<ReservingCreateResult> {
    await this.rateLimit.spend();
    try {
      return await this.orderRepo.createReserving(input);
    } catch (error) {
      if (error instanceof TooManyPendingOrdersError) {
        throw this.tooManyPending(error.userId, error.pendingCount);
      }
      if (error instanceof CheckoutKeyQueuedError) {
        // Queued since this request looked, so a retry finds it and is told where it stands.
        throw new ConflictException('A request with this Idempotency-Key is already in progress');
      }
      throw error;
    }
  }

  private tooManyPending(userId: string, pendingCount: number): ConflictException {
    this.logger.warn({ userId, pendingCount }, 'checkout refused: too many pending orders');
    return tooManyPendingOrders();
  }

  private async freeze(order: Order, { scope, key }: IdempotencyContext): Promise<OrderView> {
    const view = toView(order);
    await this.idempotencyStore.markCompleted({
      scope,
      key,
      responseStatus: HttpStatus.CREATED,
      responseBody: view,
      orderId: view.id,
    });
    return view;
  }
}

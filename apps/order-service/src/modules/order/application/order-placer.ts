import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { METRICS, type MetricsPort } from '@jcool/metrics-port';
import type { ReserveOutcome } from '../domain/checkout-saga';
import type { Order } from '../domain/order.entity';
import { OrderStatus } from '../domain/order-status';
import { toCheckoutSagaStart } from './checkout-saga-start';
import {
  CHECKOUT_SAGA_ENGINE,
  CheckoutEngineUnavailableError,
  CheckoutSagaClosedError,
  type CheckoutSagaEnginePort,
} from './ports/checkout-saga-engine.port';
import { ORDER_REPOSITORY, type OrderRepositoryPort, type ReservingCreateResult } from './ports/order-repository.port';

const LOG_CONTEXT = 'OrderPlacer';

const REFUSED: ReadonlySet<ReserveOutcome> = new Set(['OUT_OF_STOCK', 'CONTENDED', 'CONFLICT']);

/** What became of a written order. `outcome` is what this call's Try answered, null when it gave no answer. */
export type Placement =
  | { kind: 'held'; order: Order; outcome: 'HELD' }
  /** An earlier attempt at the same order got past its Try. */
  | { kind: 'held-before'; order: Order; outcome: null }
  | { kind: 'refused'; orderId: string; outcome: ReserveOutcome }
  /** Not decided, or decided without an answer about stock. The order may still be RESERVING. */
  | { kind: 'unanswered'; orderId: string; outcome: ReserveOutcome | null; reason: string; cause?: unknown };

/** Lets the saga's Try decide an order that is already written RESERVING. Safe to repeat for the same order. */
@Injectable()
export class OrderPlacer {
  constructor(
    @Inject(ORDER_REPOSITORY) private readonly orderRepo: OrderRepositoryPort,
    @Inject(CHECKOUT_SAGA_ENGINE) private readonly engine: CheckoutSagaEnginePort,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  async place({ created, order }: ReservingCreateResult): Promise<Placement> {
    const orderId = order.id as string;
    if (order.status !== OrderStatus.RESERVING) return settled(order, 'order already rejected');

    let outcome: ReserveOutcome;
    try {
      // Stamped after the id mint and the per-user lock wait, which the Try's budget must not pay for.
      // A reused order keeps its placedAt budget, so a stale one is still abandoned.
      outcome = await this.engine.reserve({
        ...toCheckoutSagaStart(order, 'checkout'),
        tryStartedAt: created ? new Date() : undefined,
      });
    } catch (error) {
      if (error instanceof CheckoutSagaClosedError) return this.readAfterClose(orderId);
      if (error instanceof CheckoutEngineUnavailableError) {
        this.logger.warn({ orderId, err: error }, 'checkout saga engine unavailable');
        return { kind: 'unanswered', orderId, outcome: null, reason: 'engine unavailable', cause: error };
      }
      throw error;
    }

    if (REFUSED.has(outcome)) {
      this.logger.warn({ orderId, outcome }, 'checkout refused: insufficient stock');
      return { kind: 'refused', orderId, outcome };
    }
    if (outcome !== 'HELD') {
      this.logger.warn({ orderId, outcome }, 'checkout try ended without an answer');
      return { kind: 'unanswered', orderId, outcome, reason: `try ${outcome}` };
    }

    const placed = order.confirmPlaced();
    if (created) this.recordPlaced(placed);
    return { kind: 'held', order: placed, outcome };
  }

  /** The run has already closed, so only the order row can tell what happened. */
  private async readAfterClose(orderId: string): Promise<Placement> {
    const order = await this.orderRepo.findById(orderId);
    if (!order) {
      throw new Error(`Order ${orderId} vanished while its checkout saga was closing`);
    }
    return settled(order, `saga closed with the order ${order.status}`);
  }

  private recordPlaced({ id, status, items, totalAmountMinor, currency }: Order): void {
    this.metrics.recordOrderCreated(status);
    this.metrics.observeOrderValue(totalAmountMinor);
    this.logger.info({ orderId: id, itemCount: items.length, totalAmountMinor, currency }, 'order placed');
  }
}

function settled(order: Order, reason: string): Placement {
  return order.status === OrderStatus.RESERVING || order.status === OrderStatus.REJECTED
    ? { kind: 'unanswered', orderId: order.id as string, outcome: null, reason }
    : { kind: 'held-before', order, outcome: null };
}

import { DomainError } from '@jcool/kernel';
import type { ReserveOutcome } from '../../domain/checkout-saga';
import type { TerminalSagaStatus } from '../../domain/checkout-invariants';
import type { Order } from '../../domain/order.entity';
import type { OrderStatus } from '../../domain/order-status';
import { MAX_PENDING_ORDERS_PER_USER } from '../../order.constants';

export const ORDER_REPOSITORY = Symbol('ORDER_REPOSITORY');

/** Thrown by `createReserving` before the Try, so a refusal leaves no order and no reservation. */
export class TooManyPendingOrdersError extends DomainError {
  constructor(
    public readonly userId: string,
    public readonly pendingCount: number,
  ) {
    super(`User ${userId} already has ${pendingCount} pending orders (max ${MAX_PENDING_ORDERS_PER_USER})`);
    this.name = 'TooManyPendingOrdersError';
  }
}

/** Thrown by `createReserving` when the key already names a queued checkout. Nothing was written. */
export class CheckoutKeyQueuedError extends DomainError {
  constructor(public readonly idempotencyKey: string) {
    super(`Idempotency-Key ${idempotencyKey} belongs to a queued checkout`);
    this.name = 'CheckoutKeyQueuedError';
  }
}

/**
 * The last row of a list page, in the list's `(created_at, id)` order. `createdAt` is the
 * microsecond-exact UTC text Postgres rendered: a JS Date would drop the microseconds and skip or
 * repeat the rows sharing that millisecond.
 */
export interface OrderListCursor {
  createdAt: string;
  id: string;
}

export interface OrderPageQuery {
  /** 1-based. */
  page: number;
  pageSize: number;
}

/** The page after `after`; runs no count. */
export interface OrderKeysetQuery {
  after: OrderListCursor;
  pageSize: number;
}

export type OrderListQuery = OrderPageQuery | OrderKeysetQuery;

export interface AdminOrderFilter {
  status?: OrderStatus;
  userId?: string;
}

export type AdminOrderPageQuery = OrderPageQuery & AdminOrderFilter;
export type AdminOrderKeysetQuery = OrderKeysetQuery & AdminOrderFilter;
export type AdminOrderListQuery = OrderListQuery & AdminOrderFilter;

export interface OrderKeysetPage {
  items: Order[];
  /** Null when this page reaches the end of the list. */
  nextCursor: OrderListCursor | null;
}

export interface OrderPage extends OrderKeysetPage {
  /** Rows matching the filter, not rows on this page — the client needs it to know there are more. */
  total: number;
}

export interface ReservingCreateResult {
  /** false = an order already carries this key; it is returned as it is now, in any status. */
  created: boolean;
  order: Order;
}

/** A settled checkout order as the invariant checker reads it. */
export interface SettledSagaOrder {
  id: string;
  status: TerminalSagaStatus;
  /** ISO text with its microseconds, which a Date would drop and the scan would then never get past. */
  finalizedAt: string;
  /** Moves on every write, so a refund that left and came back between two reads still shows. */
  updatedAt: Date;
}

/** The order as one read saw it, for comparing against an earlier read. */
export interface OrderStatusStamp {
  status: OrderStatus;
  updatedAt: Date;
}

/** The three refund edges; `requestedBy` lands in the `order.refunded` event. */
export type ApplyRefundChangeInput = { orderId: string } & (
  | { from: typeof OrderStatus.PAID; to: typeof OrderStatus.REFUNDING }
  | { from: typeof OrderStatus.REFUNDING; to: typeof OrderStatus.PAID }
  | { from: typeof OrderStatus.REFUNDING; to: typeof OrderStatus.REFUNDED; requestedBy: string }
);

/** Where a scan stopped: the last row it read. */
export type SettledSagaOrderCursor = Pick<SettledSagaOrder, 'id' | 'finalizedAt'>;

/** `already`: the order is in the target status, nothing was written. `stale`: it is somewhere else. */
export type SagaWriteResult = 'applied' | 'already' | 'stale';

/** `held`: a failed Try found the order already PENDING, so an earlier attempt's hold stands. */
export type TryWriteResult = SagaWriteResult | 'held';

/** `reason` is the rejected order's finalize_reason. */
export type ApplyTryResultInput =
  | { orderId: string; outcome: 'HELD'; reason: null }
  | { orderId: string; outcome: Exclude<ReserveOutcome, 'HELD'>; reason: string };

export interface ApplyOrderChangeInput {
  orderId: string;
  from: OrderStatus[];
  to: OrderStatus;
  reason: string | null;
  paymentRef?: string | null;
}

export interface CreateReservingInput {
  order: Order;
  idempotencyKey: string | null;
  /** The order's id, then one per item, when the caller has already minted them. */
  ids?: string[];
}

export interface OrderRepositoryPort {
  /**
   * The saga's first transaction: the order alone, RESERVING, with no hold, event or key flip. An
   * order already under the same key comes back with `created: false`. Serialized per user with
   * `pg_advisory_xact_lock`, then throws `TooManyPendingOrdersError` once the user has the cap of
   * orders still in flight (RESERVING, PENDING, CONFIRMING) and checkouts queued, or
   * `CheckoutKeyQueuedError` when a queued checkout has the key.
   */
  createReserving(input: CreateReservingInput): Promise<ReservingCreateResult>;

  /** What the cap counts. Unlocked, so only a hint: `createReserving` counts again under the lock. */
  countInFlight(userId: string): Promise<number>;

  /** The order this key placed, in any status. A rejected order has given its key up. */
  findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<Order | null>;

  /**
   * The saga's second transaction, after the Try answered. HELD moves the order to PENDING, appends
   * `order.placed` and freezes the key with the 201 body; anything else rejects it and clears the
   * order's key, so a retry under the same key places a new order.
   */
  applyTryResult(input: ApplyTryResultInput): Promise<TryWriteResult>;

  /** One saga status change, compare-and-set on `from`, with the target status's event if it has one. */
  applyOrderChange(input: ApplyOrderChangeInput): Promise<SagaWriteResult>;

  /**
   * One refund status change, compare-and-set on `from`. Only REFUNDED emits an event
   * (`order.refunded`) and restamps the settlement; the other two edges leave both alone.
   */
  applyRefundChange(input: ApplyRefundChangeInput): Promise<SagaWriteResult>;

  /** `(status, updated_at)` of each order that still exists; a deleted one has no key. */
  findStatusesByIds(orderIds: string[]): Promise<Map<string, OrderStatusStamp>>;

  /**
   * Null when the order is absent, someone else's, RESERVING or REJECTED — all indistinguishable, so
   * a buyer cannot probe ids or the saga's internal states.
   */
  findForUser(orderId: string, userId: string): Promise<Order | null>;

  /** Not user-scoped — for cross-context callers that authorize ownership themselves. */
  findById(orderId: string): Promise<Order | null>;

  /** Newest first; leaves out RESERVING and REJECTED, from the page and the total alike. */
  findPageForUser(userId: string, query: OrderPageQuery): Promise<OrderPage>;

  /** The same list walked by cursor: always scoped to `userId`, whatever order the cursor names. */
  findKeysetPageForUser(userId: string, query: OrderKeysetQuery): Promise<OrderKeysetPage>;

  /** RESERVING orders placed before `cutoff`, oldest first. */
  findReservingOlderThan(cutoff: Date, limit: number): Promise<Order[]>;

  /**
   * Saga orders (a payment deadline set) that settled with `finalized_at` in [from, to], in
   * (finalized_at, id) order, the page after `after`.
   */
  findTerminalSagaOrdersInWindow(
    window: { from: Date; to: Date },
    after: SettledSagaOrderCursor | null,
    limit: number,
  ): Promise<SettledSagaOrder[]>;

  /** Deletes up to `limit` REJECTED orders, items included, finalized before `cutoff`. Returns the count. */
  deleteRejectedBefore(cutoff: Date, limit: number): Promise<number>;

  /** The same page unscoped, for the admin queue. A status filter rides `idx_orders_status_created_id`. */
  findPage(query: AdminOrderPageQuery): Promise<OrderPage>;

  /** The admin queue walked by cursor; the filters come from the request, never from the cursor. */
  findKeysetPage(query: AdminOrderKeysetQuery): Promise<OrderKeysetPage>;
}

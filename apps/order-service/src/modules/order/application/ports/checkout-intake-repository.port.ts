import type { CheckoutIntake } from '../../domain/checkout-intake';
import type { IntakeLimits, IntakeOccupancy, IntakeRefusal } from '../../domain/checkout-intake-limits';
import type { Order } from '../../domain/order.entity';

export const CHECKOUT_INTAKE_REPOSITORY = Symbol('CHECKOUT_INTAKE_REPOSITORY');

/** What an Idempotency-Key was used for. `ahead`, as in `countAhead`, when it is known already. */
export type RequestKeyTarget =
  { kind: 'queued'; intake: CheckoutIntake; ahead?: number } | { kind: 'order'; orderId: string };

export type AcceptIntakeResult =
  | { kind: 'accepted'; intake: CheckoutIntake; ahead: number }
  /** The key was used while this request was on its way here; nothing was written. */
  | { kind: 'key-taken'; target: RequestKeyTarget }
  | { kind: 'refused'; reason: IntakeRefusal; occupancy: IntakeOccupancy };

export type NewCheckoutIntake = Omit<CheckoutIntake, 'status' | 'code' | 'leaseUntil'>;

export type IntakeSettlement =
  { status: 'PLACED'; code: null } | { status: 'REFUSED'; code: string } | { status: 'EXPIRED'; code: null };

export interface CheckoutIntakeRepositoryPort {
  findByKey(userId: string, idempotencyKey: string): Promise<RequestKeyTarget | null>;
  find(id: string): Promise<CheckoutIntake | null>;
  findForUser(id: string, userId: string): Promise<CheckoutIntake | null>;

  /** Unlocked, so only a hint: `accept` counts again. */
  occupancy(userId: string, clientNetwork: string | null): Promise<IntakeOccupancy>;
  /** How many were queued before this one and still wait. */
  countAhead(intake: CheckoutIntake): Promise<number>;
  /** Whether any waits that is not overdue. */
  hasQueued(): Promise<boolean>;
  countQueuedBefore(acceptedBefore: Date): Promise<number>;

  /**
   * One transaction: the limits, the row, the key and the `checkout.requested` event. The user's and the
   * network's counts are taken under their locks; the queue's is not, so it can end over its limit by as
   * many as are being accepted at once.
   */
  accept(intake: NewCheckoutIntake, clientNetwork: string | null, limits: IntakeLimits): Promise<AcceptIntakeResult>;

  /** QUEUED → PROCESSING for the one that has waited longest and is not overdue. Null: none is left to take. */
  claimNext(now: Date, leaseUntil: Date): Promise<CheckoutIntake | null>;
  /** A new lease on a PROCESSING checkout whose lease has lapsed. Null: someone else has it, or it moved on. */
  reclaim(id: string, now: Date, leaseUntil: Date): Promise<CheckoutIntake | null>;

  /** Ends the lease early, so a retry need not wait for it to lapse. */
  release(id: string, orderId: string): Promise<void>;

  /**
   * Writes the checkout's order RESERVING and returns it with its id. Null: nothing was written, as the order
   * exists already or the checkout is no longer PROCESSING under this order id.
   */
  createOrder(intake: CheckoutIntake, order: Order, itemIds: string[]): Promise<Order | null>;

  /**
   * Ends an open checkout. False when it has ended or moved to another order, or when it would end without
   * an order while `orderId` is written and not REJECTED.
   */
  settle(id: string, orderId: string, settlement: IntakeSettlement): Promise<boolean>;

  /**
   * PROCESSING → QUEUED under a new order id, with a new `checkout.requested`, for a checkout whose order was
   * REJECTED though stock may be left. It keeps its age, and so its place and its expiry.
   */
  requeue(intake: CheckoutIntake, nextOrderId: string): Promise<boolean>;

  /** PROCESSING checkouts whose worker is gone, oldest lease first. */
  findLapsed(now: Date, limit: number): Promise<string[]>;
  /** QUEUED checkouts past `expiresAt`. */
  findOverdue(now: Date, limit: number): Promise<CheckoutIntake[]>;

  /** Retention: settled checkouts, which take their keys along. */
  deleteSettledBefore(cutoff: Date, limit: number): Promise<number>;
  /** Retention: keys of orders. The order keeps its own copy, so the key still finds it. */
  deleteOrderKeysBefore(cutoff: Date, limit: number): Promise<number>;
}

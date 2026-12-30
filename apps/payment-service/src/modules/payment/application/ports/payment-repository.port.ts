import type { DrizzleTx } from '../../../../database';
import type { DisputeStage } from '../../domain/charge-standing';
import type { PaymentStatus } from '../../domain/payment-status';
import type { Payment } from '../../domain/payment.entity';

export const PAYMENT_REPOSITORY = Symbol('PAYMENT_REPOSITORY');

/** The active-payment partial-unique index firing — the DB backstop for "never double-charge". */
export class DuplicateActivePaymentError extends Error {
  constructor(orderId: string) {
    super(`Order already has an active payment: ${orderId}`);
    this.name = 'DuplicateActivePaymentError';
  }
}

export interface UpdatePaymentStatusOptions {
  providerIntentId?: string | null;
  tx?: DrizzleTx;
  /**
   * Compare-and-set guard for callers that decided on an unlocked read: pass the status you read and
   * a webhook that settled the payment meanwhile is detected (null return) instead of overwritten.
   */
  expectedStatus?: PaymentStatus;
}

export interface PaymentRepositoryPort {
  /** `id` is minted by the caller when the insert runs inside a transaction; omitted, the repository mints. */
  create(payment: Payment, tx?: DrizzleTx, id?: string): Promise<Payment>;

  /** The latest payment for an order — a retried checkout leaves older rows behind. */
  findByOrderId(orderId: string, tx?: DrizzleTx): Promise<Payment | null>;

  findByProviderSessionId(providerSessionId: string, tx?: DrizzleTx): Promise<Payment | null>;

  /** The order's captured attempt; at most one exists, since a SUCCEEDED attempt counts as active. */
  findSucceededByOrderId(orderId: string, tx?: DrizzleTx): Promise<Payment | null>;

  /** The newest attempt carrying the PaymentIntent, whatever its status. */
  findByProviderIntentId(providerIntentId: string, tx?: DrizzleTx): Promise<Payment | null>;

  /** Null when the id is unknown or `expectedStatus` no longer matches. The adapter only writes —
   * the state-machine guard lives in the domain entity. */
  updateStatus(id: string, status: PaymentStatus, options?: UpdatePaymentStatusOptions): Promise<Payment | null>;

  /** The order's one payment not FAILED/EXPIRED, locked. Lock the order's header first. */
  findActiveByOrderIdForUpdate(tx: DrizzleTx, orderId: string): Promise<Payment | null>;

  /**
   * Participant payments the reconciler should look at, oldest first: PENDING under any header, and
   * AUTHORIZED under a CANCELLED/FENCED header (a hold nobody will capture).
   */
  findStaleTcc(options: { updatedBefore: Date; limit: number }): Promise<Payment[]>;

  /** Moves a payment that had nothing to report to the back of the reconcile queue. */
  bumpUpdatedAt(id: string, expectedStatus: PaymentStatus): Promise<void>;

  /** CAS from `expectedGen`; false when another attempt already rotated the key. */
  incrementKeyGen(id: string, expectedGen: number): Promise<boolean>;

  /**
   * Charges last read back from Stripe before `readBefore`, or never, that have an open dispute or a
   * failed refund nobody has paid back. In no order, so one that keeps failing holds no other back.
   */
  findChargesToReread(options: { readBefore: Date; limit: number }): Promise<Payment[]>;

  /** False when a reading of the charge that began later is already recorded. */
  recordDisputeStage(
    tx: DrizzleTx,
    id: string,
    reading: { stage: DisputeStage | null; readAt: Date },
  ): Promise<boolean>;
}

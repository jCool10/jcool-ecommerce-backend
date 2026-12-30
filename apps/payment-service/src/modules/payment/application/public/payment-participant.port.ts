import type { PaymentOrderStatus } from '../../domain/payment-order-status';

export const PAYMENT_PARTICIPANT = Symbol('PAYMENT_PARTICIPANT');

export type { PaymentOrderStatus };
// What every command throws when Stripe or its breaker refuses; the caller may tell it from a DB fault.
export { PaymentGatewayError } from '../ports/payment-gateway.port';

export interface OpenSessionInput {
  orderId: string;
  /** The order total. Locked in by the first open; any later open with a different charge is CLOSED. */
  amountMinor: number;
  currency: string;
  /** The session dies at this instant; too close to now and no new one is opened. */
  expiresAt: Date;
}

export type OpenSessionResult =
  | { outcome: 'OPENED'; paymentId: string; redirectUrl?: string; clientSecret?: string; providerSessionId: string }
  | { outcome: 'CLOSED' }
  /** Stripe will never take this charge; `reason` is its error code. */
  | { outcome: 'REFUSED'; reason: string };

export type CaptureOutcome = 'CAPTURED' | 'IDEMPOTENT' | 'NOT_CAPTURABLE' | 'CONFLICT';

export type CancelOutcome = 'CANCELLED' | 'FENCED' | 'IDEMPOTENT' | 'CAPTURED_CONFLICT';

export type RefundOutcome = 'REFUNDED' | 'IDEMPOTENT' | 'PENDING' | 'REFUND_FAILED' | 'NOT_REFUNDABLE';

export interface RefundResult {
  outcome: RefundOutcome;
  /** Stripe's failure reason or refusal code, on REFUND_FAILED. */
  reason?: string;
}

export interface SettleRefundInput {
  orderId: string;
  /** The admin who paid the buyer. Recorded, like the note and the amount, by the first call only. */
  settledBy: string;
  amountMinor: number;
  note: string;
}

export type SettleRefundResult =
  | { outcome: 'SETTLED' | 'IDEMPOTENT' }
  /** No failed refund, or the buyer has the whole charge back through Stripe or the bank. */
  | { outcome: 'NOT_OWED' }
  /** The bank may still return the money, so paying it by hand could return it twice. */
  | { outcome: 'DISPUTED' }
  | { outcome: 'UNDERPAID'; owedMinor: number };

export interface PaymentParticipantStatus {
  header: PaymentOrderStatus | null;
  /** The payment currently holding or holding-then-captured the money, null when there is none. */
  authorizedPaymentId: string | null;
  hasAuthorizedAttempt: boolean;
  hasSucceededAttempt: boolean;
}

/**
 * Payment's TCC participant over Stripe manual capture, fenced per order by its `payment_orders`
 * header. Each command opens its own transactions and never holds one across a Stripe call. Business
 * outcomes are returned; a Stripe or DB fault is thrown and the caller retries the same command.
 * Payment never reads the order: amount and deadline come from the caller.
 *
 * capture answers CONFLICT when nothing was authorized yet (the caller is out of order) and
 * NOT_CAPTURABLE when the hold is gone. A cancel with no header yet writes FENCED, and every later
 * open is CLOSED.
 */
export interface PaymentParticipant {
  openSession(input: OpenSessionInput): Promise<OpenSessionResult>;

  capture(input: { orderId: string }): Promise<CaptureOutcome>;

  cancel(input: { orderId: string }): Promise<CancelOutcome>;

  /**
   * Refunds the captured attempt in full, at most once per order. PENDING means Stripe holds the
   * refund; asking again later reads it back. `requestedBy` is recorded by the first call only.
   */
  refund(input: { orderId: string; requestedBy: string }): Promise<RefundResult>;

  /** Records that a refund Stripe failed was paid back by hand. Moves no money, changes no header. */
  settleRefund(input: SettleRefundInput): Promise<SettleRefundResult>;

  /** One lock-free query for the whole batch; every id asked for gets a key. Callers send at most 200. */
  statusOf(orderIds: string[]): Promise<Map<string, PaymentParticipantStatus>>;
}

/** Declaration order matches payment's `payment_order_status` enum. */
export const PAYMENT_ORDER_STATUSES = [
  'OPEN',
  'AUTHORIZED',
  'CAPTURED',
  'CANCELLED',
  'FENCED',
  'REFUNDING',
  'REFUNDED',
  'REFUND_FAILED',
] as const;
export type PaymentOrderStatus = (typeof PAYMENT_ORDER_STATUSES)[number];

/** `REFUSED`: Stripe will never take this charge, so asking again is pointless. */
export const SESSION_OUTCOMES = ['OPENED', 'CLOSED', 'REFUSED'] as const;
export type SessionOutcome = (typeof SESSION_OUTCOMES)[number];

export const CAPTURE_OUTCOMES = ['CAPTURED', 'IDEMPOTENT', 'NOT_CAPTURABLE', 'CONFLICT'] as const;
export type CaptureOutcome = (typeof CAPTURE_OUTCOMES)[number];

export const CANCEL_OUTCOMES = ['CANCELLED', 'FENCED', 'IDEMPOTENT', 'CAPTURED_CONFLICT'] as const;
export type CancelOutcome = (typeof CANCEL_OUTCOMES)[number];

/** `PENDING`: Stripe holds the refund and the caller asks again later. */
export const REFUND_OUTCOMES = ['REFUNDED', 'IDEMPOTENT', 'PENDING', 'REFUND_FAILED', 'NOT_REFUNDABLE'] as const;
export type RefundOutcome = (typeof REFUND_OUTCOMES)[number];

/** Stripe failed or its breaker is open. Not an outcome: the caller retries, as on any 503. */
export const PROVIDER_UNAVAILABLE = 'PROVIDER_UNAVAILABLE';
export type ProviderUnavailable = typeof PROVIDER_UNAVAILABLE;

export interface ProviderUnavailableResponse {
  statusCode: number;
  code: ProviderUnavailable;
  message: string;
  requestId?: string;
}

export interface OpenSessionBody {
  /** The order total, locked in by the first open; a later open with another charge is CLOSED. */
  amountMinor: number;
  currency: string;
  /** ISO-8601. Too close to now and no new session opens: CLOSED, not a 400. One still open is handed back. */
  expiresAt: string;
}

export type OpenSessionResponse =
  | {
      outcome: 'OPENED';
      /** The attempt the session belongs to; `/status` names it once it is authorized. */
      paymentId: string;
      providerSessionId: string;
      redirectUrl?: string;
      clientSecret?: string;
    }
  | { outcome: 'CLOSED' }
  /** `reason` is Stripe's error code. */
  | { outcome: 'REFUSED'; reason: string };

export interface CaptureResponse {
  outcome: CaptureOutcome;
}

export interface CancelResponse {
  outcome: CancelOutcome;
}

/** No amount: the participant refunds exactly what it captured. */
export interface RefundBody {
  /** The admin who asked, a user id. Recorded once; a repeat by someone else keeps the first. */
  requestedBy: string;
}

export interface RefundResponse {
  outcome: RefundOutcome;
  /** Stripe's failure reason or error code, on `REFUND_FAILED`. */
  reason?: string;
}

/**
 * `DISPUTED`: the bank may still return the money. `NOT_OWED`: no failed refund, or the buyer has the
 * whole charge back already.
 */
export const SETTLE_REFUND_OUTCOMES = ['SETTLED', 'IDEMPOTENT', 'NOT_OWED', 'DISPUTED', 'UNDERPAID'] as const;
export type SettleRefundOutcome = (typeof SETTLE_REFUND_OUTCOMES)[number];

export const MAX_SETTLEMENT_NOTE = 500;

/** Recorded once: a repeat keeps the first admin, amount and note. */
export interface SettleRefundBody {
  settledBy: string;
  /** What the buyer was paid outside Stripe; less than what is owed is refused. */
  amountMinor: number;
  /** 1 to `MAX_SETTLEMENT_NOTE` characters. May name the buyer, so no service logs it. */
  note: string;
}

export type SettleRefundResponse =
  { outcome: Exclude<SettleRefundOutcome, 'UNDERPAID'> } | { outcome: 'UNDERPAID'; owedMinor: number };

export interface PaymentStatusBody {
  orderIds: string[];
}

export interface PaymentStatusEntry {
  /** `null` when payment never heard of the order. */
  header: PaymentOrderStatus | null;
  /** The attempt holding, or holding then capturing, the money. */
  authorizedPaymentId: string | null;
  hasAuthorizedAttempt: boolean;
  hasSucceededAttempt: boolean;
}

export interface PaymentStatusResponse {
  /** Every id asked for is a key. */
  statuses: Record<string, PaymentStatusEntry>;
}

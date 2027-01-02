// Nothing here may import prom-client or a framework: application code depends on this seam and
// must not pull infrastructure with it.

export const METRICS = Symbol('METRICS');

export type CartOperation = 'add' | 'update' | 'remove' | 'clear';

/**
 * `error` is Redis unreachable — a served-from-source read, NOT a cold miss, and the signal that
 * the cache is down. The stampede-protected path reports exactly one outcome per lookup
 * (hit_local/hit_fresh/hit_stale/miss/error_fallthrough) plus the work it did (lock_*, rebuild).
 * `hit_local` came from this process's memory; the other two hits came from Redis.
 */
export type CacheResult =
  | 'hit_local'
  | 'miss'
  | 'error'
  | 'hit_fresh'
  | 'hit_stale'
  | 'rebuild'
  | 'lock_acquired'
  | 'lock_wait'
  | 'lock_timeout'
  | 'error_fallthrough'
  | 'store_rejected';

/** The `cache` label: a fixed set, never a key. */
export type CacheName = 'catalog' | 'media_key' | 'availability';

/** `half_open` is the single trial call that decides whether the downstream has recovered. */
export type BreakerState = 'closed' | 'half_open' | 'open';

/** `rejected` never reached the downstream; `fallback` is the degraded answer served in its place. */
export type BreakerCallResult = 'success' | 'failure' | 'timeout' | 'rejected' | 'fallback';

/** `refused` leaves the row unpublished for a later tick, so it counts a delay, not a loss. */
export type PublishResult = 'published' | 'refused';

/** `duplicate` is a redelivery the inbox collapsed — routine, not a failure. `failed` rolled back. */
export type ConsumeResult = 'processed' | 'duplicate' | 'failed';

export type DeadLetterReason = 'permanent' | 'attempts_exhausted';

/** A checkout saga or refund activity that calls a participant; a refund's restock counts as `restock`. */
export type SagaStep =
  | 'try_reserve'
  | 'commit_stock'
  | 'capture_payment'
  | 'release_stock'
  | 'restock'
  | 'cancel_payment'
  | 'refund_payment';

/** The participant's own outcome, lower-cased; `error` is a call that threw and will be retried. */
export type SagaStepOutcome =
  | 'reserved'
  | 'out_of_stock'
  | 'contended'
  | 'conflict'
  | 'applied'
  | 'idempotent'
  | 'captured'
  | 'not_capturable'
  | 'cancelled'
  | 'fenced'
  | 'captured_conflict'
  | 'refunded'
  | 'refund_pending'
  | 'refund_failed'
  | 'error';

export type CompensationKind = 'release_stock' | 'restock' | 'cancel_payment';

export type CompensationReason =
  | 'try_failed'
  | 'try_timeout'
  | 'abandoned'
  | 'expired'
  | 'cancelled'
  | 'commit_conflict'
  | 'capture_failed'
  | 'late_authorization';

export type CheckoutInvariantKind =
  | 'captured_without_paid'
  | 'paid_without_capture'
  | 'paid_without_commit'
  | 'orphan_hold'
  | 'committed_on_dead_order'
  | 'authorized_on_dead_order'
  | 'refunded_without_refund'
  | 'refunded_without_restock';

export type InvariantCheckResult = 'ok' | 'violations' | 'error';

/**
 * WHICH PATH noticed money the buyer is owed — the observer, not the cause. `refund_failed` is a
 * refund Stripe refused or failed, so nothing will return the money unless a person does.
 */
export type RefundOwedSource = 'webhook_direct' | 'refund_failed';

export type MailKind = 'email_verification' | 'password_reset' | 'order_paid' | 'order_refunded';

/** `miss` is a read-through to the user-service, paid for on the request path. */
export type SessionEpochLookupResult = 'hit' | 'miss';

export type TccParticipant = 'inventory' | 'payment';

export type TccOp =
  | 'try'
  | 'commit'
  | 'release'
  | 'restock'
  | 'lapse_release'
  | 'open_session'
  | 'capture'
  | 'cancel'
  | 'record_authorization'
  | 'refund'
  | 'settle_refund';

/** The command's own outcome, lower-cased; `error` is a command that threw instead of answering. */
export type TccBranchOutcome =
  | 'reserved'
  | 'out_of_stock'
  | 'contended'
  | 'applied'
  | 'idempotent'
  | 'conflict'
  | 'opened'
  | 'closed'
  | 'refused'
  | 'captured'
  | 'not_capturable'
  | 'cancelled'
  | 'fenced'
  | 'captured_conflict'
  | 'recorded'
  | 'recorded_late'
  | 'already_recorded'
  | 'amount_mismatch'
  | 'stray_voided'
  | 'refunded'
  | 'refund_pending'
  | 'refund_failed'
  | 'not_refundable'
  | 'settled'
  | 'not_owed'
  | 'disputed'
  | 'underpaid'
  | 'error';

export type StockReserveStrategy = 'pessimistic' | 'optimistic' | 'conditional';

/**
 * One per stock UPDATE a reserve ran and got an answer from, or per line it settled without one: `cas_lost`
 * is an UPDATE that matched nothing because another writer moved the row first, `held` a line this order
 * already holds. A statement that timed out or failed reports nothing; the Try's `error` outcome counts it.
 */
export type StockReserveOutcome = 'won' | 'cas_lost' | 'shortfall' | 'held';

/** `unavailable` let the order through unchecked. */
export type StockGateDecisionLabel = 'admitted' | 'sold_out' | 'user_limit' | 'unavailable';

export type StockGateActiveMode = 'shadow' | 'enforce';

/** `unanswered` is a Try with no definite outcome. */
export type StockGateTryResult = 'held' | 'refused' | 'unanswered';

/**
 * `unknown`: the database or the gate could not be read, or a later write hid the answer. `skipped`: enough
 * checks were already running.
 */
export type StockGateRefusalCheck = 'right' | 'wrong' | 'unknown' | 'skipped';

export type StockGateWriteOp = 'settle' | 'cancel' | 'reconcile';

/** How a queued checkout ended. `expired` is the one the queue is to blame for. */
export type CheckoutIntakeOutcome = 'placed' | 'refused' | 'expired';

/**
 * Every `string` parameter below is a Prometheus LABEL: callers pass only bounded values, never an
 * id/email/sku/concrete path (those belong on logs and spans).
 */
export interface MetricsPort {
  /** Recorded on DRAFT → PENDING, not on draft creation. */
  recordOrderCreated(status: string): void;
  observeOrderValue(amountMinor: number): void;
  /** Successful mutations only. */
  recordCartOperation(op: CartOperation): void;
  /** `event` is the bounded AuthAuditEvent union. */
  recordAuthEvent(event: string, outcome: 'success' | 'failure'): void;
  recordCacheOperation(cache: CacheName, result: CacheResult): void;
  /** Measured under the single-flight lock, so it is the number the lock lease must stay ahead of. */
  observeCacheRebuild(cache: CacheName, seconds: number): void;
  /** `breaker` is a fixed dependency name, never a per-call value. Same for the two below. */
  setBreakerState(breaker: string, state: BreakerState): void;
  recordBreakerTransition(breaker: string, to: BreakerState): void;
  recordBreakerCall(breaker: string, result: BreakerCallResult): void;
  /** `route` is a route TEMPLATE; the concrete path would be unbounded. */
  recordRateLimitRejection(tier: string, route: string): void;
  recordEventPublished(eventType: string, result: PublishResult): void;
  /** `eventType` must be a registered event name, never a value straight off the wire. Same below. */
  recordEventConsumed(eventType: string, result: ConsumeResult): void;
  recordConsumeRetry(eventType: string): void;
  recordDeadLetter(eventType: string, reason: DeadLetterReason): void;
  /** Every attempt, retries included: a step retried until it lands counts each answer it got. */
  recordSagaStep(step: SagaStep, outcome: SagaStepOutcome): void;
  /** Only the attempt that applied it, so retries of a landed compensation are not counted again. */
  recordCompensation(kind: CompensationKind, reason: CompensationReason): void;
  /** Every kind, zeros included: one left out would keep its last value. */
  setCheckoutInvariantViolations(counts: Record<CheckoutInvariantKind, number>): void;
  recordInvariantCheck(result: InvariantCheckResult): void;
  /** Observations, not refunds — one order can raise several. */
  recordRefundOwed(source: RefundOwedSource): void;
  /** Nothing retries a failed send, so this counts mail actually lost, not mail delayed. */
  recordMailSendFailure(kind: MailKind): void;
  /** `sweep` is a fixed `context:table` name. Same for the two below. */
  recordRetentionSweep(sweep: string, rows: number): void;
  observeRetentionSweepDuration(sweep: string, seconds: number): void;
  /** Separate from the rows counter: reclaiming nothing and failing to run look alike there. */
  recordRetentionSweepFailure(sweep: string): void;
  recordMediaBytesReclaimed(bytes: number): void;
  recordSessionEpochLookup(result: SessionEpochLookupResult): void;
  recordTccBranch(participant: TccParticipant, op: TccOp, outcome: TccBranchOutcome): void;
  recordStockReserveStatement(strategy: StockReserveStrategy, outcome: StockReserveOutcome): void;
  /** The reserve call alone, shortfalls included. */
  observeStockReserveDuration(strategy: StockReserveStrategy, seconds: number): void;
  /** A Try's transaction from its first statement to COMMIT or ROLLBACK: how long it can hold a stock row. */
  observeTryTransaction(strategy: StockReserveStrategy, seconds: number): void;
  recordStockGateDecision(mode: StockGateActiveMode, decision: StockGateDecisionLabel): void;
  /** The checkout's wait for the decision, failures included. */
  observeStockGateDuration(seconds: number): void;
  /** One per order written through the gate: what the gate had said, against what the Try did. */
  recordStockGateVerdict(mode: StockGateActiveMode, decision: StockGateDecisionLabel, result: StockGateTryResult): void;
  /** One per audited `SOLD_OUT`: whether the database had the units at that moment. A `count` of 0 creates the series. */
  recordStockGateRefusalCheck(result: StockGateRefusalCheck, count?: number): void;
  /** The gate's copy of the stock, or an order's place in it, was not updated. */
  recordStockGateWriteFailure(op: StockGateWriteOp): void;
  /** One per queued checkout, when it ends. `waitedSeconds` runs from the moment it was accepted. */
  recordCheckoutIntakeSettled(outcome: CheckoutIntakeOutcome, waitedSeconds: number): void;
  /** An attempt ended without an answer about stock, and the checkout went back into the queue. */
  recordCheckoutIntakeRequeued(): void;
  /** Money was captured on a payment the order had already cancelled. Each one needs a human. */
  recordCaptureConflict(): void;
  /** A refund the shop did not issue landed on a captured order; the order still reads paid. */
  recordRefundUntracked(): void;
  /** A payment sweep that got answers from the provider, or had nothing to ask. No series until the first one. */
  recordReconcileSuccess(): void;
}

import type { Provider } from '@nestjs/common';
import { makeCounterProvider, makeGaugeProvider, makeHistogramProvider } from '@willsoto/nestjs-prometheus';

// Prometheus conventions to hold to: `_total` suffix for counters, base-unit suffix (`_seconds`)
// for histograms, and no id/email/sku in any labelName (the cardinality iron rule).

export const HTTP_REQUEST_DURATION_SECONDS = 'http_request_duration_seconds';
export const HTTP_REQUESTS_TOTAL = 'http_requests_total';
// Shed requests are answered before Nest routes them, so they never reach the RED series above.
export const HTTP_REQUESTS_SHED_TOTAL = 'http_requests_shed_total';
export const HTTP_REQUESTS_IN_FLIGHT = 'http_requests_in_flight';

export const ORDERS_CREATED_TOTAL = 'orders_created_total';
export const ORDER_VALUE_MINOR = 'order_value_minor';
export const CART_OPERATIONS_TOTAL = 'cart_operations_total';
export const CATALOG_CACHE_OPERATIONS_TOTAL = 'catalog_cache_operations_total';
export const AUTH_EVENTS_TOTAL = 'auth_events_total';

export const CACHE_REBUILD_DURATION_SECONDS = 'cache_rebuild_duration_seconds';
// A gauge, not a counter: "open right now" is what pages someone; how often it got there is the
// transitions counter below.
export const CIRCUIT_BREAKER_STATE = 'circuit_breaker_state';
export const CIRCUIT_BREAKER_TRANSITIONS_TOTAL = 'circuit_breaker_transitions_total';
export const CIRCUIT_BREAKER_CALLS_TOTAL = 'circuit_breaker_calls_total';
export const RATE_LIMIT_REJECTIONS_TOTAL = 'rate_limit_rejections_total';

export const MESSAGING_PUBLISH_TOTAL = 'messaging_publish_total';
export const MESSAGING_CONSUME_TOTAL = 'messaging_consume_total';
export const MESSAGING_CONSUME_RETRIES_TOTAL = 'messaging_consume_retries_total';
export const MESSAGING_DLQ_TOTAL = 'messaging_dlq_total';

// Counted per attempt by the saga's activities, never by the workflow: workflow code replays.
export const SAGA_STEP_TOTAL = 'saga_step_total';
export const SAGA_COMPENSATION_TOTAL = 'saga_compensation_total';
export const PAYMENT_REFUND_OWED_TOTAL = 'payment_refund_owed_total';

export const CHECKOUT_INVARIANT_VIOLATIONS = 'checkout_invariant_violations';
export const CHECKOUT_INVARIANT_CHECK_TOTAL = 'checkout_invariant_check_total';

// Sent after its transaction commits, so nothing retries it: every increment is one notification
// the recipient will never receive.
export const MAIL_SEND_FAILURES_TOTAL = 'mail_send_failures_total';

export const RETENTION_ROWS_DELETED_TOTAL = 'retention_rows_deleted_total';
export const RETENTION_SWEEP_DURATION_SECONDS = 'retention_sweep_duration_seconds';
export const RETENTION_SWEEP_FAILURES_TOTAL = 'retention_sweep_failures_total';

// Rows are already counted by the retention sweep; bytes is what those rows cost, and the two
// diverge whenever a few very large objects are what actually accumulated.
export const MEDIA_BYTES_RECLAIMED_TOTAL = 'media_bytes_reclaimed_total';

export const SESSION_EPOCH_LOOKUPS_TOTAL = 'session_epoch_lookups_total';

export const TCC_BRANCH_TOTAL = 'tcc_branch_total';
export const INVENTORY_RESERVE_STATEMENTS_TOTAL = 'inventory_reserve_statements_total';
export const INVENTORY_RESERVE_DURATION_SECONDS = 'inventory_reserve_duration_seconds';
export const INVENTORY_TRY_TRANSACTION_SECONDS = 'inventory_try_transaction_seconds';
export const STOCK_GATE_DECISIONS_TOTAL = 'stock_gate_decisions_total';
export const STOCK_GATE_DURATION_SECONDS = 'stock_gate_duration_seconds';
export const STOCK_GATE_REFUSAL_CHECKS_TOTAL = 'stock_gate_refusal_checks_total';
export const STOCK_GATE_VERDICTS_TOTAL = 'stock_gate_verdicts_total';
export const STOCK_GATE_WRITE_FAILURES_TOTAL = 'stock_gate_write_failures_total';
export const CHECKOUT_INTAKE_WAIT_SECONDS = 'checkout_intake_wait_seconds';
export const CHECKOUT_INTAKE_REQUEUED_TOTAL = 'checkout_intake_requeued_total';
export const PAYMENT_CAPTURE_CONFLICT_TOTAL = 'payment_capture_conflict_total';
export const PAYMENT_REFUND_UNTRACKED_TOTAL = 'payment_refund_untracked_total';
export const PAYMENT_RECONCILE_LAST_SUCCESS_TIMESTAMP_SECONDS = 'payment_reconcile_last_success_timestamp_seconds';

// Latency buckets (seconds). Tuned to a k6 baseline (2026-08-15, ~21 req/s): global p99 ≈ 22ms;
// the argon2 auth routes are the tail (register ≈ 98ms, from a small sample). Dense resolution
// across 1–150ms, where every route's p95/p99 sits; the 0.25s boundary is the latency-SLO
// threshold; 2.5s is only an outlier catch (the old 5s bucket never saw traffic).
export const HTTP_LATENCY_BUCKETS = [
  0.001, 0.0025, 0.005, 0.01, 0.02, 0.035, 0.05, 0.075, 0.1, 0.15, 0.25, 0.5, 1, 2.5,
];
// Order-value buckets in minor units (VND has no minor unit → dong). Tuned to the baseline: mean
// order ≈ 21M and ~95% of orders land between 10M and 50M, so resolution is concentrated there
// (the old 10M ceiling was blind above it — most orders overflowed into +Inf).
export const ORDER_VALUE_BUCKETS = [
  100_000, 500_000, 1_000_000, 2_500_000, 5_000_000, 10_000_000, 15_000_000, 20_000_000, 30_000_000, 50_000_000,
  100_000_000,
];
// Rebuild buckets (seconds). A rebuild is one catalog query, so resolution sits where those land
// (single-digit ms to ~100ms); the 5s tail exists to make a rebuild that outlives the default lock
// lease visible rather than lumped into +Inf.
export const CACHE_REBUILD_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
// Retention sweep buckets (seconds). A sweep is one bounded DELETE, so the healthy range is
// milliseconds; the long tail exists because the interesting reading is a sweep approaching
// RETENTION_SWEEP_TIMEOUT_MS (default 30s), which is the point it starts skipping its own ticks.
export const RETENTION_SWEEP_BUCKETS = [0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 10, 30];
// A Try spends single-digit ms when its stock row is free; the tail runs to the default lock budget
// (INVENTORY_TRY_LOCK_TIMEOUT_MS, 2s). A budget raised past 5s lands its slowest Trys in +Inf.
export const STOCK_RESERVE_BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
// Up to the longest life a queued checkout can be configured to have, 90s and its slack.
export const CHECKOUT_INTAKE_WAIT_BUCKETS = [1, 2, 5, 10, 15, 20, 30, 45, 60, 75, 90, 120];

/**
 * Eager DI providers, so every metric appears in `/metrics` (HELP/TYPE) before its first
 * observation rather than popping into existence when something happens to touch it.
 */
export const HTTP_METRIC_PROVIDERS: Provider[] = [
  makeHistogramProvider({
    name: HTTP_REQUEST_DURATION_SECONDS,
    help: 'HTTP request duration in seconds (RED). Labels: method, route (template), status_code.',
    labelNames: ['method', 'route', 'status_code'],
    buckets: HTTP_LATENCY_BUCKETS,
  }),
  makeCounterProvider({
    name: HTTP_REQUESTS_TOTAL,
    help: 'Total HTTP requests (RED). Labels: method, route (template), status_code.',
    labelNames: ['method', 'route', 'status_code'],
  }),
];

export const LOAD_SHEDDING_METRIC_PROVIDERS: Provider[] = [
  makeCounterProvider({
    name: HTTP_REQUESTS_SHED_TOTAL,
    help: 'Requests answered 503 because the process already had its limit in flight. Labels: method.',
    labelNames: ['method'],
  }),
  makeGaugeProvider({
    name: HTTP_REQUESTS_IN_FLIGHT,
    help: 'Requests admitted and not yet answered; health and metrics probes are not counted.',
  }),
];

export const BUSINESS_METRIC_PROVIDERS: Provider[] = [
  makeCounterProvider({
    name: ORDERS_CREATED_TOTAL,
    help: 'Orders placed (DRAFT → PENDING), by resulting status.',
    labelNames: ['status'],
  }),
  makeHistogramProvider({
    name: ORDER_VALUE_MINOR,
    help: 'Placed-order value distribution in minor currency units.',
    buckets: ORDER_VALUE_BUCKETS,
  }),
  makeCounterProvider({
    name: CART_OPERATIONS_TOTAL,
    help: 'Cart write operations, by op (add/update/remove/clear).',
    labelNames: ['op'],
  }),
  makeCounterProvider({
    name: CATALOG_CACHE_OPERATIONS_TOTAL,
    help: 'Read-through cache lookups, by cache (catalog = product pages, availability = stock levels). Exactly one outcome per lookup: hit_local when this process answered from memory, hit_fresh/hit_stale/miss when Redis answered or was refilled, error/error_fallthrough when Redis was unreachable and the source answered instead. The same metric also counts the work a lookup did — lock_acquired, rebuild, lock_wait, lock_timeout (waited for another rebuilder and got nothing), store_rejected — so a hit ratio must name the outcome values on both sides of the division instead of dividing by the total.',
    labelNames: ['cache', 'result'],
  }),
  makeCounterProvider({
    name: AUTH_EVENTS_TOTAL,
    help: 'Auth audit events, by event and outcome.',
    labelNames: ['event', 'outcome'],
  }),
  makeCounterProvider({
    name: MESSAGING_PUBLISH_TOTAL,
    help: 'Publish attempts by the relay, by event_type and result (published = accepted by the queue, refused = kept for a later tick). Attempts, not rows: a tick that rolls back after publishing has already counted, and the row is counted again when the next tick resends it.',
    labelNames: ['event_type', 'result'],
  }),
  makeCounterProvider({
    name: MESSAGING_CONSUME_TOTAL,
    help: 'Domain events consumed, by event_type and result (processed = effect applied, duplicate = collapsed by the inbox, failed = effect rolled back).',
    labelNames: ['event_type', 'result'],
  }),
  makeCounterProvider({
    name: MESSAGING_CONSUME_RETRIES_TOTAL,
    help: 'Failed deliveries the queue will retry after a backoff, by event_type.',
    labelNames: ['event_type'],
  }),
  makeCounterProvider({
    name: MESSAGING_DLQ_TOTAL,
    help: 'Messages moved to the dead-letter queue, by event_type and reason (permanent = retrying could never fix it, attempts_exhausted = it stayed broken for the whole budget).',
    labelNames: ['event_type', 'reason'],
  }),
  makeCounterProvider({
    name: SAGA_STEP_TOTAL,
    help: 'Checkout saga and admin refund participant calls, per attempt, by step (try_reserve/commit_stock/capture_payment/release_stock/restock/cancel_payment/refund_payment; restock also counts a refund putting stock back) and outcome (the participant answer lower-cased, refund_pending/refund_failed for a refund Stripe holds or failed, or error when the call threw and will be retried). A retried step counts every attempt, so idempotent next to applied is a retry that found its work done; conflict on a compensation or refund step is retried until a human resolves it.',
    labelNames: ['step', 'outcome'],
  }),
  makeCounterProvider({
    name: SAGA_COMPENSATION_TOTAL,
    help: 'Compensations applied, once each, by kind (release_stock/restock/cancel_payment) and reason (try_failed/try_timeout/abandoned/expired/cancelled/commit_conflict/capture_failed/late_authorization). One saga can apply several kinds for the same reason.',
    labelNames: ['kind', 'reason'],
  }),
  makeCounterProvider({
    name: PAYMENT_REFUND_OWED_TOTAL,
    help: 'Times a path found money the buyer is owed that nothing will return, labelled by which path saw it: webhook_direct = a paid checkout session no payment header owns, so no saga will capture or void it; refund_failed = a refund Stripe refused or failed, at once or after reporting it done. Observations, not refunds, so alert on any increase and get the count from the database, never by summing this.',
    labelNames: ['source'],
  }),
  makeGaugeProvider({
    name: CHECKOUT_INVARIANT_VIOLATIONS,
    help: 'Settled checkout orders whose participants disagree with them, by kind, as of the last complete invariant check. Every kind is written on each complete run, zeros included; a failed run leaves the previous values.',
    labelNames: ['kind'],
  }),
  makeCounterProvider({
    name: CHECKOUT_INVARIANT_CHECK_TOTAL,
    help: 'Invariant checker runs, by result (ok/violations = complete, error = visibility or a participant failed and the gauge was left as it was).',
    labelNames: ['result'],
  }),
  makeCounterProvider({
    name: MAIL_SEND_FAILURES_TOTAL,
    help: 'Messages the transport refused or could not deliver, by kind. Nothing retries them: the auth kinds are re-triggerable by the user (resend verification, ask for another reset link), order_paid and order_refunded are a confirmation and a refund notice simply lost.',
    labelNames: ['kind'],
  }),
  makeCounterProvider({
    name: RETENTION_ROWS_DELETED_TOTAL,
    help: 'Rows reclaimed by the retention sweeps, by sweep (context:table). A label that stays flat is either a table with nothing to collect or a sweep that is not running — retention_sweep_failures_total is what tells the two apart.',
    labelNames: ['sweep'],
  }),
  makeHistogramProvider({
    name: RETENTION_SWEEP_DURATION_SECONDS,
    help: 'Time one retention sweep took, by sweep. Read comparatively: the sweep well above the others is the one that will start exceeding its timeout and skipping its own ticks.',
    labelNames: ['sweep'],
    buckets: RETENTION_SWEEP_BUCKETS,
  }),
  makeCounterProvider({
    name: RETENTION_SWEEP_FAILURES_TOTAL,
    help: 'Retention sweeps that threw or exceeded their timeout, by sweep. Failures are isolated per sweep, so this rising on one label says nothing about the others.',
    labelNames: ['sweep'],
  }),
  makeCounterProvider({
    name: MEDIA_BYTES_RECLAIMED_TOTAL,
    help: 'Bytes the media sweep deleted from the bucket. Pairs with retention_rows_deleted_total{sweep="media:assets"}: rows say how many uploads were abandoned, this says what they cost.',
  }),
  makeCounterProvider({
    name: SESSION_EPOCH_LOOKUPS_TOTAL,
    help: 'Session-epoch reads from Redis, by result (hit, or miss = read through to the user-service). Keys are never evicted, so a sustained miss rate means Redis lost data, not that it is cold.',
    labelNames: ['result'],
  }),
  makeCounterProvider({
    name: TCC_BRANCH_TOTAL,
    help: 'TCC participant commands, by participant (inventory/payment), op and outcome. Business outcomes such as conflict or idempotent are answers, not failures; error is a command that threw (timeout, DB or provider fault) and will be retried by its caller.',
    labelNames: ['participant', 'op', 'outcome'],
  }),
  makeCounterProvider({
    name: INVENTORY_RESERVE_STATEMENTS_TOTAL,
    help: 'Stock reservation steps of the inventory Try that returned, by strategy (pessimistic/optimistic/conditional) and outcome: won = an UPDATE that reserved, cas_lost = an optimistic UPDATE another writer beat (the line is then retried, found held or short, or answered CONTENDED), shortfall = a line refused for lack of stock, held = a line the order already held. One per UPDATE, or per line settled without one, rolled-back Trys included. A statement that timed out on a lock or failed is not counted here: tcc_branch_total{participant="inventory",op="try",outcome="error"} counts those Trys.',
    labelNames: ['strategy', 'outcome'],
  }),
  makeHistogramProvider({
    name: INVENTORY_RESERVE_DURATION_SECONDS,
    help: 'Time the inventory Try spent reserving stock for every line of one order, lock waits included, by strategy.',
    labelNames: ['strategy'],
    buckets: STOCK_RESERVE_BUCKETS,
  }),
  makeHistogramProvider({
    name: INVENTORY_TRY_TRANSACTION_SECONDS,
    help: 'Inventory Try transactions from their first statement to COMMIT or ROLLBACK, by strategy: the longest a Try can hold a stock row lock. The pool wait before the first statement is not in it.',
    labelNames: ['strategy'],
    buckets: STOCK_RESERVE_BUCKETS,
  }),
  makeCounterProvider({
    name: STOCK_GATE_DECISIONS_TOTAL,
    help: 'What the stock gate told a checkout before its order was written, by mode and decision. In shadow the answer is only counted. unavailable = no answer, so the checkout went on unchecked.',
    labelNames: ['mode', 'decision'],
  }),
  makeHistogramProvider({
    name: STOCK_GATE_DURATION_SECONDS,
    help: 'Time a checkout waited for the stock gate, failures included.',
    buckets: STOCK_RESERVE_BUCKETS,
  }),
  makeCounterProvider({
    name: STOCK_GATE_REFUSAL_CHECKS_TOTAL,
    help: 'Sold-out decisions of the stock gate checked against Postgres at that moment, by result. Only shadow asks for the check. wrong = Postgres had the units, beyond those other orders had places for, and the gate had not been told in the time a settle takes; unknown = one of the two could not be read, or a later write hid the answer; skipped = enough checks were already running. A refusal caused by a place that never became a hold counts as right.',
    labelNames: ['result'],
  }),
  makeCounterProvider({
    name: STOCK_GATE_VERDICTS_TOTAL,
    help: 'Orders written through the gate, by what it had said and what the Try then did (held, refused, unanswered). decision="sold_out" with result="held" is not a mistake of the gate by itself, since stock can come back before the Try: stock_gate_refusal_checks_total counts the mistakes. In enforce only the orders the gate let through get here.',
    labelNames: ['mode', 'decision', 'result'],
  }),
  makeCounterProvider({
    name: STOCK_GATE_WRITE_FAILURES_TOTAL,
    help: 'Updates of the stock gate that failed, by op: settle = a level the stock moved to, cancel = the place of an order that will not be held, reconcile = a whole periodic refresh. The gate is off by that much until the next settle, the place lapsing, or the next reconcile.',
    labelNames: ['op'],
  }),
  makeHistogramProvider({
    name: CHECKOUT_INTAKE_WAIT_SECONDS,
    help: 'Time from accepting a queued checkout to ending it, by how it ended: placed, refused (no stock) or expired (nobody got to it in time).',
    labelNames: ['outcome'],
    buckets: CHECKOUT_INTAKE_WAIT_BUCKETS,
  }),
  makeCounterProvider({
    name: CHECKOUT_INTAKE_REQUEUED_TOTAL,
    help: 'Queued checkouts put back into the queue because an attempt ended without an answer about stock.',
  }),
  makeCounterProvider({
    name: PAYMENT_CAPTURE_CONFLICT_TOTAL,
    help: 'Captures that landed on a payment whose order had already been cancelled: the buyer was charged for an order that will not ship. Any increase needs a refund decision by a human.',
  }),
  makeCounterProvider({
    name: PAYMENT_REFUND_UNTRACKED_TOTAL,
    help: 'Refunds the shop did not issue (the Stripe dashboard, another API key) that landed on a captured order. The order still reads paid and its stock stays sold until an admin refunds it, which adopts the refund instead of sending a second one.',
  }),
  makeGaugeProvider({
    name: PAYMENT_RECONCILE_LAST_SUCCESS_TIMESTAMP_SECONDS,
    help: 'When this replica last finished a payment reconcile sweep that got answers from the provider, or found nothing to ask, in unix seconds. One replica sweeps at a time, so read the max across them. No series before the first such sweep.',
  }),
  makeHistogramProvider({
    name: CACHE_REBUILD_DURATION_SECONDS,
    help: 'Time to rebuild one cache entry from its source, measured while the single-flight lock is held, by cache.',
    labelNames: ['cache'],
    buckets: CACHE_REBUILD_BUCKETS,
  }),
  makeGaugeProvider({
    name: CIRCUIT_BREAKER_STATE,
    help: 'Current circuit-breaker state per breaker: 0 = closed, 1 = half_open, 2 = open.',
    labelNames: ['breaker'],
  }),
  makeCounterProvider({
    name: CIRCUIT_BREAKER_TRANSITIONS_TOTAL,
    help: 'Circuit-breaker state changes, by breaker and the state entered (to).',
    labelNames: ['breaker', 'to'],
  }),
  makeCounterProvider({
    name: CIRCUIT_BREAKER_CALLS_TOTAL,
    help: 'Calls through a circuit breaker, by breaker and result (success/failure/timeout/rejected = refused while open/fallback = the degraded answer served instead). failure and timeout are calls the downstream actually cost us; rejected are ones it never saw, so a rising rejected rate with no failures is the breaker working, not a new outage.',
    labelNames: ['breaker', 'result'],
  }),
  makeCounterProvider({
    name: RATE_LIMIT_REJECTIONS_TOTAL,
    help: 'Requests rejected with 429, by throttler tier and route (template, never a concrete path).',
    labelNames: ['tier', 'route'],
  }),
];

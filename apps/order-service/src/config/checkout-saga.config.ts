import { parseIntOr } from '@jcool/platform/config';

// Keyed by env var so env validation resolves an unset var to the same value this config loads.
export const CHECKOUT_SAGA_DEFAULTS = {
  CHECKOUT_PAYMENT_DEADLINE_SEC: 3600,
  CHECKOUT_MIN_TOTAL_MINOR: 20_000,
  CHECKOUT_HOLD_SAFETY_SEC: 3600,
  CHECKOUT_TRY_TIMEOUT_MS: 3000,
  CHECKOUT_RESERVE_WAIT_MS: 6000,
  CHECKOUT_CANCEL_WAIT_MS: 10_000,
  // Long enough that a buyer who obeys it stays inside ORDER_THROTTLE, 10 requests a minute.
  CHECKOUT_RETRY_AFTER_SEC: 7,
  CHECKOUT_MAX_IN_FLIGHT: 0,
  CHECKOUT_ADMIT_PER_SEC: 0,
  CHECKOUT_REAPER_INTERVAL_MS: 60_000,
  CHECKOUT_RESERVING_ORPHAN_SEC: 60,
  SAGA_AUTH_GRACE_SEC: 180,
  SAGA_ACTIVITY_TIMEOUT_MS: 60_000,
  SAGA_ACTIVITY_CONCURRENCY: 10,
  SAGA_LOCAL_ACTIVITY_CONCURRENCY: 10,
  SAGA_RETRY_BASE_MS: 1000,
  SAGA_RETRY_CAP_MS: 300_000,
  TEMPORAL_WORKER_SHUTDOWN_GRACE_MS: 4000,
  TEMPORAL_WORKER_SHUTDOWN_FORCE_MS: 4000,
  SAGA_OVERDUE_GRACE_SEC: 300,
  CHECKOUT_INVARIANT_INTERVAL_MS: 60_000,
  CHECKOUT_INVARIANT_SETTLE_SEC: 600,
  CHECKOUT_INVARIANT_WINDOW_SEC: 86_400,
  CHECKOUT_INVARIANT_BATCH_SIZE: 200,
  REFUND_WAIT_MS: 10_000,
  REFUND_PENDING_POLL_BASE_MS: 60_000,
  REFUND_PENDING_POLL_MAX_MS: 3_600_000,
} as const;

// Above the platform's 10: the saga worker's two activity pools draw on the same pool as HTTP and the
// order-events worker (5 + 10 + 10 + 5 spare = 30).
export const ORDER_DB_POOL_MAX_DEFAULT = 32;

const int = (key: keyof typeof CHECKOUT_SAGA_DEFAULTS): number =>
  parseIntOr(process.env[key], CHECKOUT_SAGA_DEFAULTS[key]);

const optionalInt = (value: string | undefined): number | undefined => (value ? Number(value) : undefined);

export const checkoutSagaConfig = () => ({
  checkoutSaga: {
    // From placedAt.
    paymentDeadlineSec: int('CHECKOUT_PAYMENT_DEADLINE_SEC'),
    // Stripe publishes no VND minimum: it asks for the equivalent of the settlement currency's, 0.50 USD
    // for one. This sits above that with room for the exchange rate to move.
    minTotalMinor: int('CHECKOUT_MIN_TOTAL_MINOR'),
    // hold_until = deadline + this, so the lapsed-hold sweep never races a saga still waiting.
    holdSafetySec: int('CHECKOUT_HOLD_SAFETY_SEC'),
    tryTimeoutMs: int('CHECKOUT_TRY_TIMEOUT_MS'),
    reserveWaitMs: int('CHECKOUT_RESERVE_WAIT_MS'),
    cancelWaitMs: int('CHECKOUT_CANCEL_WAIT_MS'),
    // Retry-After on a checkout or cancel that got no answer in its wait, or a checkout refused at the door.
    retryAfterSec: int('CHECKOUT_RETRY_AFTER_SEC'),
    // Checkouts waiting for their answer at once, per process; 0 leaves them to HTTP_MAX_IN_FLIGHT.
    maxInFlight: int('CHECKOUT_MAX_IN_FLIGHT'),
    // New orders a second, all replicas together; 0 turns the limit off. Measured, never guessed: what
    // the sagas keep up with depends on Temporal's hardware.
    admitPerSec: int('CHECKOUT_ADMIT_PER_SEC'),
    reaper: {
      enabled: process.env.CHECKOUT_REAPER_ENABLED !== 'false',
      intervalMs: int('CHECKOUT_REAPER_INTERVAL_MS'),
    },
    reservingOrphanSec: int('CHECKOUT_RESERVING_ORPHAN_SEC'),
    // An authorization that lands this long after the deadline still completes the order.
    authGraceSec: int('SAGA_AUTH_GRACE_SEC'),
    activityTimeoutMs: int('SAGA_ACTIVITY_TIMEOUT_MS'),
    activityConcurrency: int('SAGA_ACTIVITY_CONCURRENCY'),
    localActivityConcurrency: int('SAGA_LOCAL_ACTIVITY_CONCURRENCY'),
    retryBaseMs: int('SAGA_RETRY_BASE_MS'),
    retryCapMs: int('SAGA_RETRY_CAP_MS'),
    // A run still open this long past its deadline is stuck, not waiting out its grace.
    overdueGraceSec: int('SAGA_OVERDUE_GRACE_SEC'),
    refund: {
      // How long the admin call waits for the run before answering 202 with the order REFUNDING.
      waitMs: int('REFUND_WAIT_MS'),
      // A refund the provider holds is asked about again from base, doubling up to max.
      pendingPollBaseMs: int('REFUND_PENDING_POLL_BASE_MS'),
      pendingPollMaxMs: int('REFUND_PENDING_POLL_MAX_MS'),
    },
    invariant: {
      enabled: process.env.CHECKOUT_INVARIANT_ENABLED !== 'false',
      intervalMs: int('CHECKOUT_INVARIANT_INTERVAL_MS'),
      // Orders finalized in the last settleSec are left alone: their compensation, the outbox and
      // visibility may still be catching up.
      settleSec: int('CHECKOUT_INVARIANT_SETTLE_SEC'),
      windowSec: int('CHECKOUT_INVARIANT_WINDOW_SEC'),
      batchSize: int('CHECKOUT_INVARIANT_BATCH_SIZE'),
      // Set at a service cut-over, so orders settled under the old topology are not judged by the new one.
      notBefore: process.env.CHECKOUT_INVARIANT_NOT_BEFORE ? new Date(process.env.CHECKOUT_INVARIANT_NOT_BEFORE) : null,
    },
    temporal: {
      address: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
      namespace: process.env.TEMPORAL_NAMESPACE ?? 'jcool',
      taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'checkout-saga',
      workerEnabled: process.env.TEMPORAL_WORKER_ENABLED !== 'false',
      workerShutdownGraceMs: int('TEMPORAL_WORKER_SHUTDOWN_GRACE_MS'),
      workerShutdownForceMs: int('TEMPORAL_WORKER_SHUTDOWN_FORCE_MS'),
      // Open checkouts kept in memory, per process; one past it is replayed from its history at every step.
      // Unset: the SDK derives it from the heap limit, which is low for a small container.
      maxCachedWorkflows: optionalInt(process.env.TEMPORAL_MAX_CACHED_WORKFLOWS),
      // Unset: the bundle built into dist in production, the TS sources otherwise.
      workflowBundlePath: process.env.TEMPORAL_WORKFLOW_BUNDLE_PATH,
    },
  },
});

export type CheckoutSagaConfig = ReturnType<typeof checkoutSagaConfig>['checkoutSaga'];

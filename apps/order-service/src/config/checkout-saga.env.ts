import { IsInt, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { IsStrictBoolean, NodeEnv, StrictInt, type EnvBase } from '@jcool/platform/config';
import { CHECKOUT_SAGA_DEFAULTS, ORDER_DB_POOL_MAX_DEFAULT } from './checkout-saga.config';

// Bracketed IPv6 or a hostname, then a port. No scheme: the SDK dials gRPC on the bare address.
const HOST_PORT =
  /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):([1-9]\d{0,3}|[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5])$/;
const INSTANT =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,3})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

export function CheckoutSagaEnv<TBase extends EnvBase>(Base: TBase) {
  class CheckoutSagaEnv extends Base {
    // The lower bounds are only sanity floors: the saga suites run whole checkouts in seconds.
    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(5)
    CHECKOUT_PAYMENT_DEADLINE_SEC?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    CHECKOUT_MIN_TOTAL_MINOR?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(10)
    CHECKOUT_HOLD_SAFETY_SEC?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(500)
    CHECKOUT_TRY_TIMEOUT_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1000)
    CHECKOUT_RESERVE_WAIT_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1000)
    CHECKOUT_CANCEL_WAIT_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    CHECKOUT_RETRY_AFTER_SEC?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    CHECKOUT_MAX_IN_FLIGHT?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    CHECKOUT_ADMIT_PER_SEC?: number;

    @IsOptional()
    @IsStrictBoolean()
    CHECKOUT_REAPER_ENABLED?: string;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1000)
    CHECKOUT_REAPER_INTERVAL_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    CHECKOUT_RESERVING_ORPHAN_SEC?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    SAGA_AUTH_GRACE_SEC?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1000)
    SAGA_ACTIVITY_TIMEOUT_MS?: number;

    // Each slot can hold a pg connection; the pool rule in validate() keeps the sum honest.
    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    @Max(20)
    SAGA_ACTIVITY_CONCURRENCY?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    @Max(20)
    SAGA_LOCAL_ACTIVITY_CONCURRENCY?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(100)
    SAGA_RETRY_BASE_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1000)
    SAGA_RETRY_CAP_MS?: number;

    @IsOptional()
    @IsString()
    @Matches(HOST_PORT, { message: 'TEMPORAL_ADDRESS must be host:port' })
    TEMPORAL_ADDRESS?: string;

    @IsOptional()
    @IsString()
    @IsNotEmpty()
    TEMPORAL_NAMESPACE?: string;

    @IsOptional()
    @IsString()
    @IsNotEmpty()
    TEMPORAL_TASK_QUEUE?: string;

    @IsOptional()
    @IsStrictBoolean()
    TEMPORAL_WORKER_ENABLED?: string;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    TEMPORAL_WORKER_SHUTDOWN_GRACE_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    TEMPORAL_WORKER_SHUTDOWN_FORCE_MS?: number;

    // The SDK takes 0 as "no cache" and raises 1 to 2; neither is ever wanted here.
    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(2)
    TEMPORAL_MAX_CACHED_WORKFLOWS?: number;

    @IsOptional()
    @IsString()
    @IsNotEmpty()
    TEMPORAL_WORKFLOW_BUNDLE_PATH?: string;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    SAGA_OVERDUE_GRACE_SEC?: number;

    @IsOptional()
    @IsStrictBoolean()
    CHECKOUT_INVARIANT_ENABLED?: string;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1000)
    CHECKOUT_INVARIANT_INTERVAL_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    CHECKOUT_INVARIANT_SETTLE_SEC?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    CHECKOUT_INVARIANT_WINDOW_SEC?: number;

    // One batch is one statusOf call per participant, and statusOf takes 200 ids at most.
    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    @Max(200)
    CHECKOUT_INVARIANT_BATCH_SIZE?: number;

    // A full instant with its offset: `Date` reads a bare date as UTC and a bare time as local.
    @IsOptional()
    @IsString()
    @Matches(INSTANT, { message: 'CHECKOUT_INVARIANT_NOT_BEFORE must be an ISO-8601 instant with an offset' })
    // The pattern alone lets 02-30 through, and Date rolls it into March.
    @IsISO8601({ strict: true }, { message: 'CHECKOUT_INVARIANT_NOT_BEFORE must be a real calendar date' })
    CHECKOUT_INVARIANT_NOT_BEFORE?: string;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1000)
    REFUND_WAIT_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1000)
    REFUND_PENDING_POLL_BASE_MS?: number;

    // Each pending poll adds about ten history events: under a ten-minute cap a refund held for a
    // month outgrows Temporal's history limit, and the server terminates the run.
    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(600_000)
    REFUND_PENDING_POLL_MAX_MS?: number;
  }
  return CheckoutSagaEnv;
}

// Defaults owned by other config namespaces; configuration.spec pins them to what actually loads.
export const CROSS_RULE_FOREIGN_DEFAULTS = {
  PAYMENT_COMMAND_TIMEOUT_MS: 45_000,
  INVENTORY_COMMAND_TIMEOUT_MS: 5000,
  API_SERVICE_TIMEOUT_MS: 2000,
  QUEUE_WORKER_CONCURRENCY: 5,
  DB_POOL_MAX: ORDER_DB_POOL_MAX_DEFAULT,
} as const;

const DEFAULTS = { ...CHECKOUT_SAGA_DEFAULTS, ...CROSS_RULE_FOREIGN_DEFAULTS };
type NumericKey = keyof typeof DEFAULTS;

// HTTP and the schedulers keep this many connections no worker can take.
export const POOL_SPARE = 5;
// Same headroom the adapters add over their own deadline, so a slow call ends on its abort signal.
const BREAKER_HEADROOM_MS = 1000;

type CrossRuleEnv = Partial<Record<NumericKey, number>> & {
  NODE_ENV?: string;
  TEMPORAL_ADDRESS?: string;
  TEMPORAL_NAMESPACE?: string;
  TEMPORAL_TASK_QUEUE?: string;
};

/** Rules no single field can express; every violation is reported, each naming both sides. */
export function assertCheckoutSagaEnv(env: CrossRuleEnv): void {
  const v = (key: NumericKey): number => env[key] ?? DEFAULTS[key];
  const shown = (key: NumericKey) => `${key} (${v(key)})`;
  const violations: string[] = [];
  const require = (ok: boolean, message: string) => {
    if (!ok) violations.push(message);
  };

  if (env.NODE_ENV === NodeEnv.Production) {
    for (const key of ['TEMPORAL_ADDRESS', 'TEMPORAL_NAMESPACE', 'TEMPORAL_TASK_QUEUE'] as const) {
      require(env[key] !== undefined, `${key}: required in production`);
    }
  }

  // A payment command may spend its whole deadline before the activity gets to record the answer.
  // Temporal does not stop an attempt it timed out.
  require(v('SAGA_ACTIVITY_TIMEOUT_MS') >
    v('PAYMENT_COMMAND_TIMEOUT_MS') +
      5000, `${shown('SAGA_ACTIVITY_TIMEOUT_MS')} must exceed ${shown('PAYMENT_COMMAND_TIMEOUT_MS')} + 5000`);
  const breakers: Array<[string, number]> = [
    [
      'inventory-service',
      Math.max(v('CHECKOUT_TRY_TIMEOUT_MS'), v('INVENTORY_COMMAND_TIMEOUT_MS')) + BREAKER_HEADROOM_MS,
    ],
    ['payment-service', v('PAYMENT_COMMAND_TIMEOUT_MS') + BREAKER_HEADROOM_MS],
    ['api-internal', v('API_SERVICE_TIMEOUT_MS') + BREAKER_HEADROOM_MS],
  ];
  for (const [breaker, timeoutMs] of breakers) {
    require(v('SAGA_ACTIVITY_TIMEOUT_MS') >
      timeoutMs, `${shown('SAGA_ACTIVITY_TIMEOUT_MS')} must exceed the ${breaker} breaker timeout (${timeoutMs})`);
  }
  // An inventory command may spend its whole deadline before the activity gets to record the answer.
  require(v('SAGA_ACTIVITY_TIMEOUT_MS') >
    v('INVENTORY_COMMAND_TIMEOUT_MS') +
      5000, `${shown('SAGA_ACTIVITY_TIMEOUT_MS')} must exceed ${shown('INVENTORY_COMMAND_TIMEOUT_MS')} + 5000`);
  require(v('CHECKOUT_RESERVE_WAIT_MS') >=
    v('CHECKOUT_TRY_TIMEOUT_MS') +
      2000, `${shown('CHECKOUT_RESERVE_WAIT_MS')} must be at least ${shown('CHECKOUT_TRY_TIMEOUT_MS')} + 2000`);
  require(v('CHECKOUT_RESERVING_ORPHAN_SEC') * 1000 >
    v(
      'CHECKOUT_RESERVE_WAIT_MS',
    ), `${shown('CHECKOUT_RESERVING_ORPHAN_SEC')} × 1000 must exceed ${shown('CHECKOUT_RESERVE_WAIT_MS')}`);
  require(v('SAGA_AUTH_GRACE_SEC') <
    v(
      'CHECKOUT_HOLD_SAFETY_SEC',
    ), `${shown('SAGA_AUTH_GRACE_SEC')} must be below ${shown('CHECKOUT_HOLD_SAFETY_SEC')}`);
  require(v('SAGA_AUTH_GRACE_SEC') <
    v('SAGA_OVERDUE_GRACE_SEC'), `${shown('SAGA_AUTH_GRACE_SEC')} must be below ${shown('SAGA_OVERDUE_GRACE_SEC')}`);
  require(v('CHECKOUT_INVARIANT_WINDOW_SEC') >
    v(
      'CHECKOUT_INVARIANT_SETTLE_SEC',
    ), `${shown('CHECKOUT_INVARIANT_WINDOW_SEC')} must exceed ${shown('CHECKOUT_INVARIANT_SETTLE_SEC')}`);
  require(v('QUEUE_WORKER_CONCURRENCY') +
    v('SAGA_ACTIVITY_CONCURRENCY') +
    v('SAGA_LOCAL_ACTIVITY_CONCURRENCY') +
    POOL_SPARE <=
    v(
      'DB_POOL_MAX',
    ), `${shown('QUEUE_WORKER_CONCURRENCY')} + ${shown('SAGA_ACTIVITY_CONCURRENCY')} + ${shown('SAGA_LOCAL_ACTIVITY_CONCURRENCY')} + ${POOL_SPARE} must not exceed ${shown('DB_POOL_MAX')}`);
  require(v('SAGA_RETRY_CAP_MS') >=
    v('SAGA_RETRY_BASE_MS'), `${shown('SAGA_RETRY_CAP_MS')} must be at least ${shown('SAGA_RETRY_BASE_MS')}`);
  require(v('REFUND_PENDING_POLL_MAX_MS') >=
    v(
      'REFUND_PENDING_POLL_BASE_MS',
    ), `${shown('REFUND_PENDING_POLL_MAX_MS')} must be at least ${shown('REFUND_PENDING_POLL_BASE_MS')}`);
  // CHECKOUT_PAYMENT_DEADLINE_SEC against the payment-service's session floor spans two processes: RUNBOOK.

  if (violations.length > 0) {
    throw new Error(`Environment validation failed -> ${violations.join('; ')}`);
  }
}

import { Injectable } from '@nestjs/common';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import { PinoLogger } from 'nestjs-pino';
import type { Counter, Gauge, Histogram } from 'prom-client';
import { toError } from '@jcool/kernel';
import type {
  BreakerCallResult,
  BreakerState,
  CacheName,
  CacheResult,
  CartOperation,
  CheckoutIntakeOutcome,
  CheckoutInvariantKind,
  CompensationKind,
  CompensationReason,
  ConsumeResult,
  DeadLetterReason,
  InvariantCheckResult,
  MailKind,
  MetricsPort,
  PublishResult,
  RefundOwedSource,
  SagaStep,
  SagaStepOutcome,
  SessionEpochLookupResult,
  StockGateActiveMode,
  StockGateDecisionLabel,
  StockGateRefusalCheck,
  StockGateTryResult,
  StockGateWriteOp,
  StockReserveOutcome,
  StockReserveStrategy,
  TccBranchOutcome,
  TccOp,
  TccParticipant,
} from '@jcool/metrics-port';
import {
  AUTH_EVENTS_TOTAL,
  CACHE_REBUILD_DURATION_SECONDS,
  CART_OPERATIONS_TOTAL,
  CATALOG_CACHE_OPERATIONS_TOTAL,
  CHECKOUT_INTAKE_REQUEUED_TOTAL,
  CHECKOUT_INTAKE_WAIT_SECONDS,
  CHECKOUT_INVARIANT_CHECK_TOTAL,
  CHECKOUT_INVARIANT_VIOLATIONS,
  CIRCUIT_BREAKER_CALLS_TOTAL,
  CIRCUIT_BREAKER_STATE,
  CIRCUIT_BREAKER_TRANSITIONS_TOTAL,
  INVENTORY_RESERVE_DURATION_SECONDS,
  INVENTORY_RESERVE_STATEMENTS_TOTAL,
  INVENTORY_TRY_TRANSACTION_SECONDS,
  MAIL_SEND_FAILURES_TOTAL,
  MEDIA_BYTES_RECLAIMED_TOTAL,
  MESSAGING_CONSUME_RETRIES_TOTAL,
  MESSAGING_CONSUME_TOTAL,
  MESSAGING_DLQ_TOTAL,
  MESSAGING_PUBLISH_TOTAL,
  ORDERS_CREATED_TOTAL,
  ORDER_VALUE_MINOR,
  PAYMENT_CAPTURE_CONFLICT_TOTAL,
  PAYMENT_RECONCILE_LAST_SUCCESS_TIMESTAMP_SECONDS,
  PAYMENT_REFUND_OWED_TOTAL,
  PAYMENT_REFUND_UNTRACKED_TOTAL,
  RATE_LIMIT_REJECTIONS_TOTAL,
  RETENTION_ROWS_DELETED_TOTAL,
  RETENTION_SWEEP_DURATION_SECONDS,
  RETENTION_SWEEP_FAILURES_TOTAL,
  SAGA_COMPENSATION_TOTAL,
  SAGA_STEP_TOTAL,
  SESSION_EPOCH_LOOKUPS_TOTAL,
  STOCK_GATE_DECISIONS_TOTAL,
  STOCK_GATE_DURATION_SECONDS,
  STOCK_GATE_REFUSAL_CHECKS_TOTAL,
  STOCK_GATE_VERDICTS_TOTAL,
  STOCK_GATE_WRITE_FAILURES_TOTAL,
  TCC_BRANCH_TOTAL,
} from './metric-definitions';

const LOG_CONTEXT = 'BusinessMetrics';

// A gauge holds a number, so the states are ordered by severity: an alert can fire on `>= 2`
// (open) without enumerating labels, and a graph reads as escalation.
const BREAKER_STATE_VALUES: Record<BreakerState, number> = { closed: 0, half_open: 1, open: 2 };

/**
 * Every record goes through `safely()` so a telemetry failure can never break the business flow.
 */
@Injectable()
export class BusinessMetrics implements MetricsPort {
  constructor(
    @InjectMetric(ORDERS_CREATED_TOTAL) private readonly ordersCreated: Counter<string>,
    @InjectMetric(ORDER_VALUE_MINOR) private readonly orderValue: Histogram<string>,
    @InjectMetric(CART_OPERATIONS_TOTAL) private readonly cartOps: Counter<string>,
    @InjectMetric(AUTH_EVENTS_TOTAL) private readonly authEvents: Counter<string>,
    @InjectMetric(CATALOG_CACHE_OPERATIONS_TOTAL) private readonly cacheOps: Counter<string>,
    @InjectMetric(MESSAGING_PUBLISH_TOTAL) private readonly eventsPublished: Counter<string>,
    @InjectMetric(MESSAGING_CONSUME_TOTAL) private readonly eventsConsumed: Counter<string>,
    @InjectMetric(MESSAGING_CONSUME_RETRIES_TOTAL) private readonly consumeRetries: Counter<string>,
    @InjectMetric(MESSAGING_DLQ_TOTAL) private readonly deadLetters: Counter<string>,
    @InjectMetric(SAGA_STEP_TOTAL) private readonly sagaSteps: Counter<string>,
    @InjectMetric(SAGA_COMPENSATION_TOTAL) private readonly compensations: Counter<string>,
    @InjectMetric(CHECKOUT_INVARIANT_VIOLATIONS) private readonly invariantViolations: Gauge<string>,
    @InjectMetric(CHECKOUT_INVARIANT_CHECK_TOTAL) private readonly invariantChecks: Counter<string>,
    @InjectMetric(PAYMENT_REFUND_OWED_TOTAL) private readonly refundsOwed: Counter<string>,
    @InjectMetric(MAIL_SEND_FAILURES_TOTAL) private readonly mailSendFailures: Counter<string>,
    @InjectMetric(RETENTION_ROWS_DELETED_TOTAL) private readonly retentionRowsDeleted: Counter<string>,
    @InjectMetric(RETENTION_SWEEP_DURATION_SECONDS) private readonly retentionSweepDuration: Histogram<string>,
    @InjectMetric(RETENTION_SWEEP_FAILURES_TOTAL) private readonly retentionSweepFailures: Counter<string>,
    @InjectMetric(MEDIA_BYTES_RECLAIMED_TOTAL) private readonly mediaBytesReclaimed: Counter<string>,
    @InjectMetric(CACHE_REBUILD_DURATION_SECONDS) private readonly cacheRebuildDuration: Histogram<string>,
    @InjectMetric(CIRCUIT_BREAKER_STATE) private readonly breakerState: Gauge<string>,
    @InjectMetric(CIRCUIT_BREAKER_TRANSITIONS_TOTAL) private readonly breakerTransitions: Counter<string>,
    @InjectMetric(CIRCUIT_BREAKER_CALLS_TOTAL) private readonly breakerCalls: Counter<string>,
    @InjectMetric(RATE_LIMIT_REJECTIONS_TOTAL) private readonly rateLimitRejections: Counter<string>,
    @InjectMetric(SESSION_EPOCH_LOOKUPS_TOTAL) private readonly sessionEpochLookups: Counter<string>,
    @InjectMetric(TCC_BRANCH_TOTAL) private readonly tccBranches: Counter<string>,
    @InjectMetric(INVENTORY_RESERVE_STATEMENTS_TOTAL) private readonly reserveStatements: Counter<string>,
    @InjectMetric(INVENTORY_RESERVE_DURATION_SECONDS) private readonly reserveDuration: Histogram<string>,
    @InjectMetric(INVENTORY_TRY_TRANSACTION_SECONDS) private readonly tryTransaction: Histogram<string>,
    @InjectMetric(STOCK_GATE_DECISIONS_TOTAL) private readonly gateDecisions: Counter<string>,
    @InjectMetric(STOCK_GATE_DURATION_SECONDS) private readonly gateDuration: Histogram<string>,
    @InjectMetric(STOCK_GATE_REFUSAL_CHECKS_TOTAL) private readonly gateRefusalChecks: Counter<string>,
    @InjectMetric(STOCK_GATE_VERDICTS_TOTAL) private readonly gateVerdicts: Counter<string>,
    @InjectMetric(STOCK_GATE_WRITE_FAILURES_TOTAL) private readonly gateWriteFailures: Counter<string>,
    @InjectMetric(CHECKOUT_INTAKE_WAIT_SECONDS) private readonly intakeWait: Histogram<string>,
    @InjectMetric(CHECKOUT_INTAKE_REQUEUED_TOTAL) private readonly intakesRequeued: Counter<string>,
    @InjectMetric(PAYMENT_CAPTURE_CONFLICT_TOTAL) private readonly captureConflicts: Counter<string>,
    @InjectMetric(PAYMENT_REFUND_UNTRACKED_TOTAL) private readonly untrackedRefunds: Counter<string>,
    @InjectMetric(PAYMENT_RECONCILE_LAST_SUCCESS_TIMESTAMP_SECONDS)
    private readonly reconcileLastSuccess: Gauge<string>,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
    // A gauge without labels is born at 0, which would read as a sweep that last succeeded in 1970.
    reconcileLastSuccess.remove();
  }

  recordOrderCreated(status: string): void {
    this.safely('orders_created', () => this.ordersCreated.inc({ status }));
  }

  observeOrderValue(amountMinor: number): void {
    this.safely('order_value', () => this.orderValue.observe(amountMinor));
  }

  recordCartOperation(op: CartOperation): void {
    this.safely('cart_operation', () => this.cartOps.inc({ op }));
  }

  recordAuthEvent(event: string, outcome: 'success' | 'failure'): void {
    this.safely('auth_event', () => this.authEvents.inc({ event, outcome }));
  }

  recordCacheOperation(cache: CacheName, result: CacheResult): void {
    this.safely('cache_operation', () => this.cacheOps.inc({ cache, result }));
  }

  recordEventPublished(eventType: string, result: PublishResult): void {
    this.safely('event_published', () => this.eventsPublished.inc({ event_type: eventType, result }));
  }

  recordEventConsumed(eventType: string, result: ConsumeResult): void {
    this.safely('event_consumed', () => this.eventsConsumed.inc({ event_type: eventType, result }));
  }

  recordConsumeRetry(eventType: string): void {
    this.safely('consume_retry', () => this.consumeRetries.inc({ event_type: eventType }));
  }

  recordDeadLetter(eventType: string, reason: DeadLetterReason): void {
    this.safely('dead_letter', () => this.deadLetters.inc({ event_type: eventType, reason }));
  }

  recordSagaStep(step: SagaStep, outcome: SagaStepOutcome): void {
    this.safely('saga_step', () => this.sagaSteps.inc({ step, outcome }));
  }

  recordCompensation(kind: CompensationKind, reason: CompensationReason): void {
    this.safely('saga_compensation', () => this.compensations.inc({ kind, reason }));
  }

  setCheckoutInvariantViolations(counts: Record<CheckoutInvariantKind, number>): void {
    this.safely('checkout_invariant_violations', () => {
      for (const [kind, violations] of Object.entries(counts)) this.invariantViolations.set({ kind }, violations);
    });
  }

  recordInvariantCheck(result: InvariantCheckResult): void {
    this.safely('checkout_invariant_check', () => this.invariantChecks.inc({ result }));
  }

  recordMailSendFailure(kind: MailKind): void {
    this.safely('mail_send_failure', () => this.mailSendFailures.inc({ kind }));
  }

  recordRefundOwed(source: RefundOwedSource): void {
    this.safely('payment_refund_owed', () => this.refundsOwed.inc({ source }));
  }

  recordRetentionSweep(sweep: string, rows: number): void {
    // Recorded even at zero, so the series exists from the first tick: a label that only appears
    // once something was deleted cannot be alerted on for having stopped.
    this.safely('retention_rows_deleted', () => this.retentionRowsDeleted.inc({ sweep }, rows));
  }

  observeRetentionSweepDuration(sweep: string, seconds: number): void {
    this.safely('retention_sweep_duration', () => this.retentionSweepDuration.observe({ sweep }, seconds));
  }

  recordRetentionSweepFailure(sweep: string): void {
    this.safely('retention_sweep_failure', () => this.retentionSweepFailures.inc({ sweep }));
  }

  recordMediaBytesReclaimed(bytes: number): void {
    if (bytes <= 0) return; // A counter cannot take 0 usefully, and an unmeasured object reports null as 0.
    this.safely('media_bytes_reclaimed', () => this.mediaBytesReclaimed.inc(bytes));
  }

  observeCacheRebuild(cache: CacheName, seconds: number): void {
    this.safely('cache_rebuild', () => this.cacheRebuildDuration.observe({ cache }, seconds));
  }

  setBreakerState(breaker: string, state: BreakerState): void {
    this.safely('breaker_state', () => this.breakerState.set({ breaker }, BREAKER_STATE_VALUES[state]));
  }

  recordBreakerTransition(breaker: string, to: BreakerState): void {
    this.safely('breaker_transition', () => this.breakerTransitions.inc({ breaker, to }));
  }

  recordBreakerCall(breaker: string, result: BreakerCallResult): void {
    this.safely('breaker_call', () => this.breakerCalls.inc({ breaker, result }));
  }

  recordRateLimitRejection(tier: string, route: string): void {
    this.safely('rate_limit_rejection', () => this.rateLimitRejections.inc({ tier, route }));
  }

  recordSessionEpochLookup(result: SessionEpochLookupResult): void {
    this.safely('session_epoch_lookup', () => this.sessionEpochLookups.inc({ result }));
  }

  recordTccBranch(participant: TccParticipant, op: TccOp, outcome: TccBranchOutcome): void {
    this.safely('tcc_branch', () => this.tccBranches.inc({ participant, op, outcome }));
  }

  recordStockReserveStatement(strategy: StockReserveStrategy, outcome: StockReserveOutcome): void {
    this.safely('inventory_reserve_statement', () => this.reserveStatements.inc({ strategy, outcome }));
  }

  observeStockReserveDuration(strategy: StockReserveStrategy, seconds: number): void {
    this.safely('inventory_reserve_duration', () => this.reserveDuration.observe({ strategy }, seconds));
  }

  observeTryTransaction(strategy: StockReserveStrategy, seconds: number): void {
    this.safely('inventory_try_transaction', () => this.tryTransaction.observe({ strategy }, seconds));
  }

  recordStockGateDecision(mode: StockGateActiveMode, decision: StockGateDecisionLabel): void {
    this.safely('stock_gate_decision', () => this.gateDecisions.inc({ mode, decision }));
  }

  observeStockGateDuration(seconds: number): void {
    this.safely('stock_gate_duration', () => this.gateDuration.observe(seconds));
  }

  recordStockGateVerdict(
    mode: StockGateActiveMode,
    decision: StockGateDecisionLabel,
    result: StockGateTryResult,
  ): void {
    this.safely('stock_gate_verdict', () => this.gateVerdicts.inc({ mode, decision, result }));
  }

  recordStockGateRefusalCheck(result: StockGateRefusalCheck, count = 1): void {
    this.safely('stock_gate_refusal_check', () => this.gateRefusalChecks.inc({ result }, count));
  }

  recordStockGateWriteFailure(op: StockGateWriteOp): void {
    this.safely('stock_gate_write_failure', () => this.gateWriteFailures.inc({ op }));
  }

  recordCheckoutIntakeSettled(outcome: CheckoutIntakeOutcome, waitedSeconds: number): void {
    this.safely('checkout_intake_settled', () => this.intakeWait.observe({ outcome }, waitedSeconds));
  }

  recordCheckoutIntakeRequeued(): void {
    this.safely('checkout_intake_requeued', () => this.intakesRequeued.inc());
  }

  recordCaptureConflict(): void {
    this.safely('payment_capture_conflict', () => this.captureConflicts.inc());
  }

  recordRefundUntracked(): void {
    this.safely('payment_refund_untracked', () => this.untrackedRefunds.inc());
  }

  recordReconcileSuccess(): void {
    this.safely('payment_reconcile_last_success', () => this.reconcileLastSuccess.setToCurrentTime());
  }

  // Swallow-and-log: a telemetry error is logged (so it's not invisible) but never rethrown.
  private safely(op: string, fn: () => void): void {
    try {
      fn();
    } catch (caught) {
      this.logger.warn({ op, err: toError(caught) }, 'metric record failed');
    }
  }
}

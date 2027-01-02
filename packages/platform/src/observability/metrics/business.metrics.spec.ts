import { Test } from '@nestjs/testing';
import { PinoLogger } from 'nestjs-pino';
import { Registry, register, type Counter } from 'prom-client';
import { describe, expect, it, vi } from 'vitest';
import type { BreakerState } from '@jcool/metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { BusinessMetrics } from './business.metrics';
import { BUSINESS_METRIC_PROVIDERS, CIRCUIT_BREAKER_STATE, ORDERS_CREATED_TOTAL } from './metric-definitions';

async function build() {
  const warn = vi.fn();
  const moduleRef = await Test.createTestingModule({
    providers: [
      ...BUSINESS_METRIC_PROVIDERS,
      BusinessMetrics,
      { provide: PinoLogger, useValue: fakePinoLogger({ warn }) },
    ],
  }).compile();
  // The providers always create into prom-client's global registry; move them into one this test owns.
  const registry = new Registry();
  for (const { name } of register.getMetricsAsArray()) registry.registerMetric(register.getSingleMetric(name)!);
  register.clear();
  return { metrics: moduleRef.get(BusinessMetrics), registry, warn };
}

describe('BusinessMetrics', () => {
  // prom-client throws on a label its definition does not declare, and `safely()` turns that into a
  // warn, so drift between a call site and metric-definitions.ts would otherwise lose the series.
  it('records every series under the labels its definition declares', async () => {
    const { metrics, registry, warn } = await build();

    metrics.recordOrderCreated('PENDING');
    metrics.observeOrderValue(125_000);
    metrics.recordCartOperation('add');
    metrics.recordAuthEvent('login.failed', 'failure');
    metrics.recordCacheOperation('catalog', 'hit_fresh');
    metrics.recordEventPublished('order.placed', 'refused');
    metrics.recordEventConsumed('order.placed', 'duplicate');
    metrics.recordConsumeRetry('order.paid');
    metrics.recordDeadLetter('order.paid', 'permanent');
    metrics.recordSagaStep('release_stock', 'idempotent');
    metrics.recordSagaStep('refund_payment', 'refund_pending');
    metrics.recordCompensation('release_stock', 'late_authorization');
    metrics.setCheckoutInvariantViolations({
      captured_without_paid: 0,
      paid_without_capture: 0,
      paid_without_commit: 0,
      orphan_hold: 2,
      committed_on_dead_order: 0,
      authorized_on_dead_order: 0,
      refunded_without_refund: 1,
      refunded_without_restock: 0,
    });
    metrics.recordInvariantCheck('violations');
    metrics.recordRefundOwed('webhook_direct');
    metrics.recordMailSendFailure('order_paid');
    metrics.recordMailSendFailure('order_refunded');
    metrics.recordRetentionSweep('messaging:outbox', 0);
    metrics.observeRetentionSweepDuration('messaging:outbox', 0.2);
    metrics.recordRetentionSweepFailure('messaging:outbox');
    metrics.recordMediaBytesReclaimed(2048);
    metrics.observeCacheRebuild('availability', 0.042);
    metrics.setBreakerState('payment_gateway', 'open');
    metrics.recordBreakerTransition('payment_gateway', 'open');
    metrics.recordBreakerCall('payment_gateway', 'rejected');
    metrics.recordRateLimitRejection('account', '/auth/login');
    metrics.recordSessionEpochLookup('miss');
    metrics.recordTccBranch('inventory', 'release', 'applied');
    metrics.recordTccBranch('payment', 'refund', 'refund_pending');
    metrics.recordStockReserveStatement('optimistic', 'cas_lost');
    metrics.observeStockReserveDuration('conditional', 0.004);
    metrics.observeTryTransaction('pessimistic', 0.012);
    metrics.recordStockGateDecision('enforce', 'sold_out');
    metrics.observeStockGateDuration(0.003);
    metrics.recordStockGateVerdict('shadow', 'sold_out', 'held');
    metrics.recordStockGateRefusalCheck('wrong');
    metrics.recordStockGateWriteFailure('settle');
    metrics.recordCheckoutIntakeSettled('expired', 75);
    metrics.recordCheckoutIntakeRequeued();
    metrics.recordCaptureConflict();
    metrics.recordRefundOwed('refund_failed');
    metrics.recordRefundUntracked();
    const beforeSweep = await registry.metrics();
    metrics.recordReconcileSuccess();

    const exposition = await registry.metrics();
    // A 0 here would read as a sweep that last succeeded in 1970.
    expect(beforeSweep).not.toMatch(/^payment_reconcile_last_success_timestamp_seconds /m);
    expect(exposition).toMatch(/^payment_reconcile_last_success_timestamp_seconds \d{10}/m);
    const expected = [
      'orders_created_total{status="PENDING"} 1',
      'order_value_minor_sum 125000',
      'cart_operations_total{op="add"} 1',
      'auth_events_total{event="login.failed",outcome="failure"} 1',
      'catalog_cache_operations_total{cache="catalog",result="hit_fresh"} 1',
      'messaging_publish_total{event_type="order.placed",result="refused"} 1',
      'messaging_consume_total{event_type="order.placed",result="duplicate"} 1',
      'messaging_consume_retries_total{event_type="order.paid"} 1',
      'messaging_dlq_total{event_type="order.paid",reason="permanent"} 1',
      'saga_step_total{step="release_stock",outcome="idempotent"} 1',
      'saga_step_total{step="refund_payment",outcome="refund_pending"} 1',
      'saga_compensation_total{kind="release_stock",reason="late_authorization"} 1',
      'checkout_invariant_violations{kind="orphan_hold"} 2',
      'checkout_invariant_violations{kind="refunded_without_refund"} 1',
      'checkout_invariant_violations{kind="refunded_without_restock"} 0',
      // Zeros are written too, so an alert sees a clean kind rather than a missing one.
      'checkout_invariant_violations{kind="captured_without_paid"} 0',
      'checkout_invariant_check_total{result="violations"} 1',
      'payment_refund_owed_total{source="webhook_direct"} 1',
      'mail_send_failures_total{kind="order_paid"} 1',
      'mail_send_failures_total{kind="order_refunded"} 1',
      // Recorded at zero so an idle sweep still has a series to alert on.
      'retention_rows_deleted_total{sweep="messaging:outbox"} 0',
      'retention_sweep_duration_seconds_count{sweep="messaging:outbox"} 1',
      'retention_sweep_failures_total{sweep="messaging:outbox"} 1',
      'media_bytes_reclaimed_total 2048',
      'cache_rebuild_duration_seconds_count{cache="availability"} 1',
      'circuit_breaker_state{breaker="payment_gateway"} 2',
      'circuit_breaker_transitions_total{breaker="payment_gateway",to="open"} 1',
      'circuit_breaker_calls_total{breaker="payment_gateway",result="rejected"} 1',
      'rate_limit_rejections_total{tier="account",route="/auth/login"} 1',
      'session_epoch_lookups_total{result="miss"} 1',
      'tcc_branch_total{participant="inventory",op="release",outcome="applied"} 1',
      'tcc_branch_total{participant="payment",op="refund",outcome="refund_pending"} 1',
      'inventory_reserve_statements_total{strategy="optimistic",outcome="cas_lost"} 1',
      'inventory_reserve_duration_seconds_count{strategy="conditional"} 1',
      'inventory_try_transaction_seconds_count{strategy="pessimistic"} 1',
      'stock_gate_decisions_total{mode="enforce",decision="sold_out"} 1',
      'stock_gate_duration_seconds_count 1',
      'stock_gate_verdicts_total{mode="shadow",decision="sold_out",result="held"} 1',
      'stock_gate_refusal_checks_total{result="wrong"} 1',
      'stock_gate_write_failures_total{op="settle"} 1',
      'checkout_intake_wait_seconds_sum{outcome="expired"} 75',
      'checkout_intake_requeued_total 1',
      'payment_capture_conflict_total 1',
      'payment_refund_owed_total{source="refund_failed"} 1',
      'payment_refund_untracked_total 1',
    ];

    expect(warn).not.toHaveBeenCalled();
    expect(expected.filter((line) => !exposition.includes(line))).toEqual([]);
  });

  // resilience.yml fires on `circuit_breaker_state >= 1` and `>= 2`.
  it('orders breaker states on the gauge as closed 0, half_open 1, open 2', async () => {
    const { metrics, registry } = await build();
    const gauge = registry.getSingleMetric(CIRCUIT_BREAKER_STATE)!;
    const valueAfter = async (state: BreakerState): Promise<number> => {
      metrics.setBreakerState('payment_gateway', state);
      return (await gauge.get()).values[0].value;
    };

    expect([await valueAfter('closed'), await valueAfter('half_open'), await valueAfter('open')]).toEqual([0, 1, 2]);
  });

  it('never throws into the caller when recording fails', async () => {
    const { metrics, registry, warn } = await build();
    vi.spyOn(registry.getSingleMetric(ORDERS_CREATED_TOTAL) as Counter, 'inc').mockImplementation(() => {
      throw new Error('registry exploded');
    });

    expect(() => metrics.recordOrderCreated('PENDING')).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

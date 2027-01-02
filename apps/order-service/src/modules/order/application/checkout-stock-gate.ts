import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { METRICS, type MetricsPort, type StockGateDecisionLabel, type StockGateTryResult } from '@jcool/metrics-port';
import type { CheckoutSagaConfig } from '../../../config/checkout-saga.config';
import type { StockGateMode } from '../../../config/stock-gate.config';
import type { ReserveOutcome } from '../domain/checkout-saga';
import type { Order } from '../domain/order.entity';
import { MAX_PENDING_ORDERS_PER_USER } from '../order.constants';
import { STOCK_GATE, type StockGateDecision, type StockGatePort } from './ports/stock-gate.port';

// For the order's own transaction before the saga's wait begins.
const HOLD_SLACK_MS = 6_000;
// The longest place the inventory-service keeps.
const MAX_HOLD_MS = 120_000;

const LABEL: Record<StockGateDecision, StockGateDecisionLabel> = {
  ADMITTED: 'admitted',
  SOLD_OUT: 'sold_out',
  USER_LIMIT: 'user_limit',
  UNAVAILABLE: 'unavailable',
};

/** The gate as checkout uses it: its mode, how long a place lasts, and what is counted. */
@Injectable()
export class CheckoutStockGate {
  private readonly mode: StockGateMode;
  private readonly holdMs: number;

  constructor(
    @Inject(STOCK_GATE) private readonly gate: StockGatePort,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
  ) {
    this.mode = config.getOrThrow<StockGateMode>('stockGate.mode');
    const { tryTimeoutMs, reserveWaitMs } = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga');
    this.holdMs = tryTimeoutMs + reserveWaitMs + HOLD_SLACK_MS;
  }

  get active(): boolean {
    return this.mode !== 'off';
  }

  /** Whether a refusal stops the checkout. In shadow it is only counted. */
  get enforced(): boolean {
    return this.mode === 'enforce';
  }

  /** `waitMs`: how long the order may wait for its turn before its Try begins. */
  async admit(orderId: string, { userId, items }: Order, waitMs = 0): Promise<StockGateDecision> {
    const startedAt = performance.now();
    const decision = await this.gate.admit({
      orderId,
      userId,
      lines: items.map(({ skuId, quantity }) => ({ skuId, quantity })),
      userLimit: MAX_PENDING_ORDERS_PER_USER,
      holdMs: Math.min(this.holdMs + waitMs, MAX_HOLD_MS),
      audit: this.mode === 'shadow',
    });
    this.metrics.observeStockGateDuration((performance.now() - startedAt) / 1000);
    if (this.mode !== 'off') this.metrics.recordStockGateDecision(this.mode, LABEL[decision]);
    return decision;
  }

  cancel(orderId: string): Promise<void> {
    return this.gate.cancel(orderId);
  }

  /**
   * What the Try did, not whether the gate was right: stock can come back in between.
   * `null`: the saga closed before it could answer, or its engine did not answer.
   */
  recordOutcome(decision: StockGateDecision, outcome: ReserveOutcome | null): void {
    if (this.mode !== 'off') this.metrics.recordStockGateVerdict(this.mode, LABEL[decision], resultOf(outcome));
  }
}

// CONTENDED and CONFLICT refuse the buyer too, but say nothing about how much stock was left.
function resultOf(outcome: ReserveOutcome | null): StockGateTryResult {
  if (outcome === 'HELD') return 'held';
  return outcome === 'OUT_OF_STOCK' ? 'refused' : 'unanswered';
}

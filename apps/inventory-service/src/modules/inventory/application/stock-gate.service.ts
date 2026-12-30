import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import type { GateAdmitResponse } from '@jcool/internal-contracts';
import { toError } from '@jcool/kernel';
import { METRICS, type MetricsPort } from '@jcool/metrics-port';
import { STOCK_GATE, type GateAdmission, type StockGatePort } from './ports/stock-gate.port';
import { STOCK_READER, type StockReaderPort } from './ports/stock-reader.port';
import type { StockStamp } from './ports/stock-repository.port';
import { StockGateRefusalAudit } from './stock-gate-refusal-audit';

const LOG_CONTEXT = 'StockGate';
const RECONCILE_BATCH = 500;
// Past this the checkout may have gone on without an answer, and a place taken now would outlive its order.
const LOAD_WITHIN_MS = 300;
const UNAVAILABLE: GateAdmitResponse = { decision: 'UNAVAILABLE', soldOut: [] };

/**
 * Turns buyers away in Redis once stock is gone, before an order or a saga exists. Postgres still decides
 * who gets the units, so nothing here may fail a checkout or a stock command: a gate that cannot answer
 * lets the order through, and a level it missed is put right by the next settle or reconcile.
 */
@Injectable()
export class StockGateService {
  private readonly enabled: boolean;
  private readonly loading = new Map<string, Promise<void>>();

  constructor(
    @Inject(STOCK_GATE) private readonly gate: StockGatePort,
    @Inject(STOCK_READER) private readonly stock: StockReaderPort,
    private readonly audit: StockGateRefusalAudit,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
    this.enabled = config.getOrThrow<boolean>('inventory.stockGate.enabled');
  }

  /** With `audit`, a refusal is also checked against the database, beside the answer rather than before it. */
  async admit(admission: GateAdmission, audit = false): Promise<GateAdmitResponse> {
    if (!this.enabled) return UNAVAILABLE;
    const startedAt = performance.now();
    try {
      let answer = await this.gate.admit(admission);
      if (answer.decision === 'UNKNOWN') {
        await this.load(answer.variantIds);
        if (performance.now() - startedAt > LOAD_WITHIN_MS) return UNAVAILABLE;
        answer = await this.gate.admit(admission);
      }
      switch (answer.decision) {
        case 'UNKNOWN':
          return UNAVAILABLE;
        case 'SOLD_OUT':
          if (audit) void this.audit.check(admission, answer.short);
          return { decision: 'SOLD_OUT', soldOut: answer.short.map(({ variantId }) => variantId) };
        default:
          return { decision: answer.decision, soldOut: [] };
      }
    } catch (error) {
      this.logger.warn({ orderId: admission.orderId, err: toError(error) }, 'stock gate unavailable, letting through');
      return UNAVAILABLE;
    }
  }

  async cancel(orderId: string): Promise<void> {
    if (!this.enabled) return;
    await this.tolerate('cancel', { orderId }, () => this.gate.cancel(orderId));
  }

  /** Call only after the transaction that wrote `levels` has committed. */
  async settle(levels: StockStamp[], orderId?: string): Promise<void> {
    if (!this.enabled || (levels.length === 0 && orderId === undefined)) return;
    await this.tolerate('settle', { orderId }, () => this.gate.settle({ orderId, levels }));
  }

  /** For a write that does not report the level it left. */
  async refresh(variantIds: string[]): Promise<void> {
    if (!this.enabled) return;
    await this.tolerate('settle', { variantIds }, async () =>
      this.gate.settle({ levels: await this.stock.stampsOf(variantIds) }),
    );
  }

  /** Heals levels whose settle was lost, or whose stock was changed behind the service. Answers how many it read. */
  async reconcile(): Promise<number> {
    if (!this.enabled) return 0;
    try {
      const variantIds = await this.gate.knownVariants();
      for (let start = 0; start < variantIds.length; start += RECONCILE_BATCH) {
        const levels = await this.stock.stampsOf(variantIds.slice(start, start + RECONCILE_BATCH));
        await this.gate.settle({ levels, onlyKnown: true });
      }
      return variantIds.length;
    } catch (error) {
      this.metrics.recordStockGateWriteFailure('reconcile');
      throw error;
    }
  }

  // One load per variant at a time, or an emptied Redis would send every waiting checkout to Postgres.
  private async load(variantIds: string[]): Promise<void> {
    const unclaimed = variantIds.filter((variantId) => !this.loading.has(variantId));
    if (unclaimed.length > 0) {
      const load = this.loadMissing(unclaimed).finally(() => {
        for (const variantId of unclaimed) this.loading.delete(variantId);
      });
      for (const variantId of unclaimed) this.loading.set(variantId, load);
    }
    await Promise.all(variantIds.flatMap((variantId) => this.loading.get(variantId) ?? []));
  }

  private async loadMissing(variantIds: string[]): Promise<void> {
    // Asked again: the previous load may have ended between this checkout's miss and its claim.
    const missing = await this.gate.unknownAmong(variantIds);
    if (missing.length === 0) return;
    const levels = await this.stock.stampsOf(missing);
    const found = new Set(levels.map(({ variantId }) => variantId));
    await this.gate.settle({ levels, absent: missing.filter((variantId) => !found.has(variantId)) });
  }

  private async tolerate(op: 'settle' | 'cancel', context: object, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.metrics.recordStockGateWriteFailure(op);
      this.logger.warn({ ...context, op, err: toError(error) }, 'stock gate write failed');
    }
  }
}

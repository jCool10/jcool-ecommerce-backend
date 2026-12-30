import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import { METRICS, type MetricsPort } from '@jcool/metrics-port';
import { STOCK_GATE, type GateAdmission, type ShortVariant, type StockGatePort } from './ports/stock-gate.port';
import { STOCK_READER, type StockReaderPort } from './ports/stock-reader.port';
import type { StockStamp } from './ports/stock-repository.port';

const LOG_CONTEXT = 'StockGateRefusalAudit';
// Longer than a settle may take, so one under way at the refusal has landed or failed by then.
const SETTLE_GRACE_MS = 200;
// The checks read through the pool the Trys use, which a sell-out keeps busy.
const MAX_AT_ONCE = 3;

type Verdict = 'right' | 'wrong' | 'unknown';

/** Counts whether the stock gate's refusals were right, against the database at the moment of each. */
@Injectable()
export class StockGateRefusalAudit implements OnModuleInit {
  private readonly enabled: boolean;
  private running = 0;

  constructor(
    @Inject(STOCK_GATE) private readonly gate: StockGatePort,
    @Inject(STOCK_READER) private readonly stock: StockReaderPort,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
    this.enabled = config.getOrThrow<boolean>('inventory.stockGate.enabled');
  }

  // increase() cannot see a counter that is born at its first mistake.
  onModuleInit(): void {
    if (!this.enabled) return;
    for (const result of ['right', 'wrong', 'unknown', 'skipped'] as const) {
      this.metrics.recordStockGateRefusalCheck(result, 0);
    }
  }

  /** Never throws, and never waits for a slot: a refusal past the limit is counted as skipped. */
  async check(admission: GateAdmission, short: ShortVariant[]): Promise<void> {
    if (this.running >= MAX_AT_ONCE) {
      this.metrics.recordStockGateRefusalCheck('skipped');
      return;
    }
    this.running += 1;
    try {
      this.metrics.recordStockGateRefusalCheck(await this.judge(admission, short));
    } catch (error) {
      this.metrics.recordStockGateRefusalCheck('unknown');
      this.logger.warn({ orderId: admission.orderId, err: toError(error) }, 'stock gate refusal not checked');
    } finally {
      this.running -= 1;
    }
  }

  /** One line really short makes the refusal right; it is wrong only if every line was. */
  private async judge({ lines }: GateAdmission, short: ShortVariant[]): Promise<Verdict> {
    const refusedAt = performance.now();
    const levels = new Map(
      (await this.stock.agedStampsOf(short.map(({ variantId }) => variantId))).map((level) => [level.variantId, level]),
    );
    const sinceRefusal = performance.now() - refusedAt;
    const quantities = new Map(lines.map(({ variantId, quantity }) => [variantId, quantity]));

    const fresh: StockStamp[] = [];
    for (const { variantId, placed } of short) {
      const level = levels.get(variantId);
      if (!level || level.available - placed < (quantities.get(variantId) ?? 0)) return 'right';
      // Units there for longer than a settle takes should have reached the gate before it refused.
      if (level.ageMs - sinceRefusal <= SETTLE_GRACE_MS) fresh.push(level);
    }
    if (fresh.length === 0) return 'wrong';

    await new Promise((resolve) => setTimeout(resolve, SETTLE_GRACE_MS));
    const copies = new Map(
      (await this.gate.levelsOf(fresh.map(({ variantId }) => variantId))).map((copy) => [copy.variantId, copy]),
    );
    const verdicts = fresh.map((level) => settled(copies.get(level.variantId), level));
    if (verdicts.includes('right')) return 'right';
    return verdicts.includes('unknown') ? 'unknown' : 'wrong';
  }
}

function settled(copy: StockStamp | undefined, level: StockStamp): Verdict {
  if (!copy || copy.version < level.version) return 'wrong';
  // A later write reached the gate, which says nothing of whether this one ever did.
  if (copy.version > level.version) return 'unknown';
  // The same version with other units is stock changed by hand, without the bump every write here makes.
  return copy.available === level.available ? 'right' : 'wrong';
}

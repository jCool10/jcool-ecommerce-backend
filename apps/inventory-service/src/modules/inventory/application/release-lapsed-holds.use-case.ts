import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import { METRICS, type MetricsPort } from '@jcool/metrics-port';
import { requireIntConfig } from '@jcool/platform/config';
import { ReservationOrderStatus } from '../domain/reservation-order-status';
import { STOCK_REPOSITORY, type StockRepositoryPort } from './ports/stock-repository.port';
import { StockGateService } from './stock-gate.service';

const LOG_CONTEXT = 'ReleaseLapsedHolds';

export interface LapsedHoldSweepSummary {
  scanned: number;
  released: number;
  /** No longer a lapsed HELD header by the time it was locked, or locked by a command right now. */
  raced: number;
  /** Threw; the next sweep retries them. */
  errors: number;
}

/**
 * Safety net for participant holds the orchestrator never resolved. It only releases stock: whether
 * the order is over is the order's call, never this sweep's. Legacy reservations have no header and
 * are never looked at here.
 */
@Injectable()
export class ReleaseLapsedHoldsUseCase {
  private readonly txBudgetMs: number;

  constructor(
    @Inject(STOCK_REPOSITORY) private readonly stockRepo: StockRepositoryPort,
    private readonly gate: StockGateService,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    this.txBudgetMs = requireIntConfig(config, 'inventory.tryLockTimeoutMs', 1);
    logger.setContext(LOG_CONTEXT);
  }

  /** Works through every lapsed hold, a batch at a time, starting no other order once `budgetMs` is spent. */
  async execute({ batchSize, budgetMs }: { batchSize: number; budgetMs: number }): Promise<LapsedHoldSweepSummary> {
    const stopAt = Date.now() + budgetMs;
    const summary: LapsedHoldSweepSummary = { scanned: 0, released: 0, raced: 0, errors: 0 };
    // Still HELD, so every later batch would start with them again.
    const leftHeld: string[] = [];

    for (;;) {
      const orderIds = await this.stockRepo.findLapsedHeaderIds({ limit: batchSize, excluding: leftHeld });
      for (const orderId of orderIds) {
        if (Date.now() >= stopAt) {
          return summary;
        }
        summary.scanned += 1;
        const outcome = await this.release(orderId);
        summary[outcome] += 1;
        if (outcome !== 'released') {
          leftHeld.push(orderId);
        }
      }
      if (orderIds.length < batchSize) {
        return summary;
      }
    }
  }

  private async release(orderId: string): Promise<'released' | 'raced' | 'errors'> {
    try {
      const levels = await this.stockRepo.transaction(
        async (tx) => {
          if (!(await this.stockRepo.lockLapsedHeader(tx, orderId))) {
            return null;
          }
          const released = await this.stockRepo.releaseReservations(tx, orderId);
          await this.stockRepo.setHeaderStatus(tx, orderId, ReservationOrderStatus.RELEASED);
          return released.levels;
        },
        { deadline: Date.now() + this.txBudgetMs },
      );
      if (!levels) {
        return 'raced';
      }
      await this.gate.settle(levels);
      this.metrics.recordTccBranch('inventory', 'lapse_release', 'applied');
      return 'released';
    } catch (error) {
      this.metrics.recordTccBranch('inventory', 'lapse_release', 'error');
      this.logger.warn({ orderId, err: toError(error) }, 'lapsed hold release failed for order');
      return 'errors';
    }
  }
}

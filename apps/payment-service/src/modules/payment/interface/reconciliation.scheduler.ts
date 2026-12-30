import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
import { METRICS, type MetricsPort } from '@jcool/metrics-port';
import { requireIntConfig } from '@jcool/platform/config';
import { runInJobContext, withSpan } from '@jcool/platform/observability';
import { toError } from '@jcool/kernel';
import { ReconcileTccPaymentsUseCase, RefreshChargeStandingsUseCase } from '../application/use-cases';

const LOG_CONTEXT = 'ReconciliationScheduler';
const INTERVAL_NAME = 'payment-reconcile';
const REFRESH_NAME = 'payment-refresh-standings';

/**
 * Owns the schedule and nothing else, so each sweep stays a plain use case a test can call directly.
 * The interval is registered dynamically rather than via `@Cron`, whose decorator is evaluated long
 * before ConfigService exists. Every replica ticks; the use cases let one sweep run at a time across them.
 */
@Injectable()
export class ReconciliationScheduler implements OnModuleInit, OnModuleDestroy {
  private running = false;
  private readonly enabled: boolean;
  private readonly intervalMs: number;
  private readonly sweep: { staleAfterSec: number; batchSize: number };

  constructor(
    private readonly reconcileTccPayments: ReconcileTccPaymentsUseCase,
    private readonly refreshChargeStandings: RefreshChargeStandingsUseCase,
    config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly cls: ClsService,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    private readonly logger: PinoLogger,
  ) {
    this.enabled = config.get<boolean>('reconcile.enabled') === true;
    this.intervalMs = requireIntConfig(config, 'reconcile.intervalMs', 1);
    this.sweep = {
      staleAfterSec: requireIntConfig(config, 'reconcile.staleAfterSec', 0),
      batchSize: requireIntConfig(config, 'reconcile.batchSize', 1),
    };
    logger.setContext(LOG_CONTEXT);
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.info('reconciliation sweep disabled');
      return;
    }
    const timer = setInterval(() => void this.tick(), this.intervalMs);
    this.schedulerRegistry.addInterval(INTERVAL_NAME, timer);
    this.logger.info({ intervalMs: this.intervalMs }, 'reconciliation sweep scheduled');
  }

  onModuleDestroy(): void {
    // Cleared explicitly: a timer surviving shutdown would keep firing against a closed pool.
    if (this.schedulerRegistry.doesExist('interval', INTERVAL_NAME)) {
      this.schedulerRegistry.deleteInterval(INTERVAL_NAME);
    }
  }

  async tick(): Promise<void> {
    if (this.running) {
      this.logger.warn('previous reconciliation sweep still running — tick skipped');
      return;
    }
    this.running = true;
    try {
      await this.reconcile();
      await this.refresh();
    } finally {
      this.running = false;
    }
  }

  private async reconcile(): Promise<void> {
    try {
      // A timer has no request and no inbound trace: the span puts a trace id on this tick's lines
      // (including the gateway probe auto-instrumentation hangs underneath), the job context puts a
      // correlation id there for readers with no tracing backend.
      const summary = await runInJobContext(this.cls, INTERVAL_NAME, () =>
        withSpan('payment.reconcile', () => this.reconcileTccPayments.execute(this.sweep)),
      );
      // A sweep in which every payment failed reconciled nothing, so it must not hold the alert off.
      if (summary !== null && (summary.scanned === 0 || summary.errors < summary.scanned)) {
        this.metrics.recordReconcileSuccess();
      }
      // Idle sweeps, and ticks another replica took, are the common case; logging them buries the rest.
      if (summary !== null && summary.scanned > 0) {
        this.logger.info(summary, 'reconciliation sweep completed');
      }
    } catch (error) {
      // Swallowed: an unhandled rejection in a timer kills the process.
      this.logger.error({ err: toError(error) }, 'reconciliation tick failed');
    }
  }

  /** Apart from the reconcile's success metric: an old dispute Stripe cannot read must not look like holds going unreconciled. */
  private async refresh(): Promise<void> {
    try {
      const summary = await runInJobContext(this.cls, REFRESH_NAME, () =>
        withSpan('payment.refresh_standings', () => this.refreshChargeStandings.execute()),
      );
      if (summary !== null && summary.scanned > 0) {
        this.logger.info(summary, 'disputed and owed charges read back from Stripe');
      }
    } catch (error) {
      this.logger.error({ err: toError(error) }, 'reading back disputed and owed charges failed');
    }
  }
}

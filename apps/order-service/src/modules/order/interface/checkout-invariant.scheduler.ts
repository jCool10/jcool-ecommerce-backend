import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import { SHUTDOWN_STEP_ORDER, ShutdownService } from '@jcool/platform/health';
import { runInJobContext, withSpan } from '@jcool/platform/observability';
import type { CheckoutSagaConfig } from '../../../config/checkout-saga.config';
import { RunCheckoutInvariantsUseCase } from '../application/use-cases';

const LOG_CONTEXT = 'CheckoutInvariantChecker';
const INTERVAL_NAME = 'checkout-invariant-checker';
// Long enough for a page; counted in the shutdown budget in RUNBOOK.md.
const STOP_WAIT_MS = 2_000;

/** Read-only, so every replica may run it; each just sets the same gauges. */
@Injectable()
export class CheckoutInvariantScheduler implements OnModuleInit, OnModuleDestroy {
  private current: Promise<void> | null = null;
  private readonly stopping = new AbortController();
  private readonly enabled: boolean;
  private readonly intervalMs: number;

  constructor(
    private readonly runCheckoutInvariants: RunCheckoutInvariantsUseCase,
    config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly cls: ClsService,
    private readonly shutdown: ShutdownService,
    private readonly logger: PinoLogger,
  ) {
    const { invariant } = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga');
    this.enabled = invariant.enabled;
    this.intervalMs = invariant.intervalMs;
    logger.setContext(LOG_CONTEXT);
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.info('checkout invariant checker disabled');
      return;
    }
    // Left running, it asks Temporal again after the client has closed, and that kills the process mid-shutdown.
    this.shutdown.registerStep({
      name: INTERVAL_NAME,
      order: SHUTDOWN_STEP_ORDER.CLOSE_QUEUE_WORKER,
      run: () => this.stop(),
    });
    const timer = setInterval(() => void this.tick(), this.intervalMs);
    this.schedulerRegistry.addInterval(INTERVAL_NAME, timer);
    this.logger.info({ intervalMs: this.intervalMs }, 'checkout invariant checker scheduled');
  }

  onModuleDestroy(): void {
    if (this.schedulerRegistry.doesExist('interval', INTERVAL_NAME)) {
      this.schedulerRegistry.deleteInterval(INTERVAL_NAME);
    }
    // Ahead of the grace period, so that a call to Temporal still being retried has ended before the client closes.
    this.stopping.abort();
  }

  async tick(): Promise<void> {
    if (this.stopping.signal.aborted) return;
    if (this.current) {
      this.logger.warn('previous invariant check still running, tick skipped');
      return;
    }
    this.current = this.check();
    await this.current;
    this.current = null;
  }

  private async check(): Promise<void> {
    const startedAt = performance.now();
    try {
      await runInJobContext(this.cls, INTERVAL_NAME, () =>
        withSpan('checkout.invariant_check', async () => {
          const { result, checked } = await this.runCheckoutInvariants.execute(this.stopping.signal);
          const durationMs = Math.round(performance.now() - startedAt);
          this.logger.info({ result, checked, durationMs }, 'checkout invariant check finished');
        }),
      );
    } catch (error) {
      this.logger.error({ err: toError(error) }, 'checkout invariant checker tick failed');
    }
  }

  private async stop(): Promise<void> {
    this.stopping.abort();
    if (!this.current) return;
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS)));
    await Promise.race([this.current, waited]);
    clearTimeout(timer);
  }
}

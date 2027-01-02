import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import { SHUTDOWN_STEP_ORDER, ShutdownService } from '@jcool/platform/health';
import { runInJobContext, withSpan } from '@jcool/platform/observability';
import type { CheckoutIntakeConfig } from '../../../config/checkout-intake.config';
import { RecoverCheckoutIntakesUseCase } from '../application/use-cases';

const LOG_CONTEXT = 'CheckoutIntakeRecovery';
const INTERVAL_NAME = 'checkout-intake-recovery';
// Counted in the shutdown budget in RUNBOOK.md.
const STOP_WAIT_MS = 2_000;

/** Runs whether or not the queue takes new checkouts. Safe on replicas: each checkout is taken by one of them. */
@Injectable()
export class CheckoutIntakeRecoveryScheduler implements OnModuleInit, OnModuleDestroy {
  private current: Promise<void> | null = null;
  private stopping = false;
  private readonly enabled: boolean;
  private readonly intervalMs: number;

  constructor(
    private readonly recoverIntakes: RecoverCheckoutIntakesUseCase,
    config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly cls: ClsService,
    private readonly shutdown: ShutdownService,
    private readonly logger: PinoLogger,
  ) {
    const { recovery } = config.getOrThrow<CheckoutIntakeConfig>('checkoutIntake');
    this.enabled = recovery.enabled;
    this.intervalMs = recovery.intervalMs;
    logger.setContext(LOG_CONTEXT);
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.info('checkout intake recovery disabled');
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
    this.logger.info({ intervalMs: this.intervalMs }, 'checkout intake recovery scheduled');
  }

  onModuleDestroy(): void {
    if (this.schedulerRegistry.doesExist('interval', INTERVAL_NAME)) {
      this.schedulerRegistry.deleteInterval(INTERVAL_NAME);
    }
    // Ahead of the grace period, which is then long enough for a pass that waits for Temporal to end.
    this.stopping = true;
  }

  async tick(): Promise<void> {
    // A pass waits for Temporal when it is down, which outlasts the interval.
    if (this.stopping || this.current) return;
    this.current = this.recover();
    await this.current;
    this.current = null;
  }

  private async recover(): Promise<void> {
    try {
      await runInJobContext(this.cls, INTERVAL_NAME, () =>
        withSpan('checkout.intake_recovery', async () => {
          const summary = await this.recoverIntakes.execute();
          if (summary.expired + summary.resumed + summary.taken + summary.failed > 0) {
            this.logger.info({ ...summary }, 'queued checkouts recovered');
          }
        }),
      );
    } catch (error) {
      this.logger.error({ err: toError(error) }, 'checkout intake recovery tick failed');
    }
  }

  private async stop(): Promise<void> {
    this.stopping = true;
    if (!this.current) return;
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS)));
    await Promise.race([this.current, waited]);
    clearTimeout(timer);
  }
}

import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import { requireIntConfig } from '@jcool/platform/config';
import { runInJobContext, withSpan } from '@jcool/platform/observability';
import { StockGateService } from '../application/stock-gate.service';

const LOG_CONTEXT = 'StockGateReconcileScheduler';
const INTERVAL_NAME = 'inventory-stock-gate-reconcile';

/** Every replica runs it: the levels carry versions, so overlapping runs only repeat each other's work. */
@Injectable()
export class StockGateReconcileScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private running = false;
  private readonly enabled: boolean;
  private readonly intervalMs: number;

  constructor(
    private readonly gate: StockGateService,
    config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly cls: ClsService,
    private readonly logger: PinoLogger,
  ) {
    this.enabled = config.getOrThrow<boolean>('inventory.stockGate.enabled');
    this.intervalMs = requireIntConfig(config, 'inventory.stockGate.reconcileMs', 1);
    logger.setContext(LOG_CONTEXT);
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    this.schedulerRegistry.addInterval(
      INTERVAL_NAME,
      setInterval(() => void this.tick(), this.intervalMs),
    );
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.schedulerRegistry.doesExist('interval', INTERVAL_NAME)) {
      this.schedulerRegistry.deleteInterval(INTERVAL_NAME);
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await runInJobContext(this.cls, INTERVAL_NAME, () =>
        withSpan('inventory.stock_gate_reconcile', async () => {
          const variants = await this.gate.reconcile();
          this.logger.debug({ variants }, 'stock gate reconciled');
        }),
      );
    } catch (error) {
      this.logger.error({ err: toError(error) }, 'stock gate reconcile failed');
    } finally {
      this.running = false;
    }
  }
}

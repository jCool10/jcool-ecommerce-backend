import type { SchedulerRegistry } from '@nestjs/schedule';
import type { ClsService } from 'nestjs-cls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { StockGateService } from '../application/stock-gate.service';
import { StockGateReconcileScheduler } from './stock-gate-reconcile.scheduler';

function build(enabled = true, reconcile = vi.fn<StockGateService['reconcile']>().mockResolvedValue(2)) {
  const registry = { addInterval: vi.fn(), deleteInterval: vi.fn(), doesExist: vi.fn().mockReturnValue(true) };
  const error = vi.fn();
  const scheduler = new StockGateReconcileScheduler(
    { reconcile } as unknown as StockGateService,
    fakeConfigService({ 'inventory.stockGate.enabled': enabled, 'inventory.stockGate.reconcileMs': 30_000 }),
    registry as unknown as SchedulerRegistry,
    { run: (fn: () => unknown) => fn(), set: vi.fn() } as unknown as ClsService,
    fakePinoLogger({ error }),
  );
  return { scheduler, registry, reconcile, error };
}

describe('StockGateReconcileScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Levels left from before the gate was last switched off may be up to an hour old.
  it('reconciles at boot, then every period, and stops on module destroy', async () => {
    const { scheduler, registry, reconcile } = build();

    scheduler.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcile).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reconcile).toHaveBeenCalledTimes(2);

    scheduler.onModuleDestroy();
    expect(registry.deleteInterval).toHaveBeenCalledWith('inventory-stock-gate-reconcile');
  });

  it('sets no timer when the gate is off', () => {
    const { scheduler, reconcile } = build(false);

    scheduler.onApplicationBootstrap();

    expect(reconcile).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips a tick while the previous one is still running', async () => {
    let finish!: (count: number) => void;
    const { scheduler, reconcile } = build(
      true,
      vi.fn(() => new Promise<number>((resolve) => (finish = resolve))),
    );

    const first = scheduler.tick();
    await scheduler.tick();
    finish(0);
    await first;

    expect(reconcile).toHaveBeenCalledOnce();
  });

  // An unhandled rejection from a timer callback takes the process down.
  it('swallows a failed reconcile and logs it', async () => {
    const { scheduler, error } = build(true, vi.fn().mockRejectedValue(new Error('Connection is closed.')));

    await expect(scheduler.tick()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledOnce();
  });
});

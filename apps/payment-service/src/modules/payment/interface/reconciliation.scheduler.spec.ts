import type { SchedulerRegistry } from '@nestjs/schedule';
import type { ClsService } from 'nestjs-cls';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ReconcileTccPaymentsUseCase,
  ReconcileTccSummary,
  RefreshChargeStandingsUseCase,
} from '../application/use-cases';
import { ReconciliationScheduler } from './reconciliation.scheduler';

const CONFIG: Record<string, unknown> = {
  'reconcile.enabled': true,
  'reconcile.intervalMs': 60_000,
  'reconcile.staleAfterSec': 120,
  'reconcile.batchSize': 50,
};

const IDLE: ReconcileTccSummary = { scanned: 0, recorded: 0, expired: 0, voided: 0, deferred: 0, errors: 0 };

function build(overrides: Record<string, unknown> = {}, execute = vi.fn().mockResolvedValue(IDLE)) {
  const registry = { addInterval: vi.fn(), deleteInterval: vi.fn(), doesExist: vi.fn().mockReturnValue(true) };
  const error = vi.fn();
  const info = vi.fn();
  const metrics = fakeMetricsPort();
  const refresh = vi.fn<RefreshChargeStandingsUseCase['execute']>().mockResolvedValue({ scanned: 0, errors: 0 });
  const make = () =>
    new ReconciliationScheduler(
      { execute } as unknown as ReconcileTccPaymentsUseCase,
      { execute: refresh } as unknown as RefreshChargeStandingsUseCase,
      fakeConfigService({ ...CONFIG, ...overrides }),
      registry as unknown as SchedulerRegistry,
      { run: (fn: () => unknown) => fn(), set: vi.fn() } as unknown as ClsService,
      metrics,
      fakePinoLogger({ error, info }),
    );
  return { make, registry, error, info, execute, refresh, succeeded: metrics.recordReconcileSuccess };
}

describe('ReconciliationScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // An undefined interval fires every event-loop turn, a busy loop against the gateway.
  it('refuses to build on a missing or out-of-range setting, even while disabled', () => {
    const invalid: Array<Record<string, unknown>> = [
      { 'reconcile.intervalMs': undefined },
      { 'reconcile.batchSize': undefined },
      { 'reconcile.staleAfterSec': undefined },
      { 'reconcile.intervalMs': 0 },
      { 'reconcile.enabled': false, 'reconcile.batchSize': -1 },
    ];

    for (const overrides of invalid) {
      expect(() => build(overrides).make(), JSON.stringify(overrides)).toThrow(/Invalid config: reconcile\./);
    }
  });

  it('registers one timer that drives the participant sweep once the period elapses', async () => {
    const { make, registry, execute } = build();

    make().onModuleInit();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(registry.addInterval).toHaveBeenCalledWith('payment-reconcile', expect.anything());
    expect(vi.getTimerCount()).toBe(1);
    expect(execute).toHaveBeenCalledExactlyOnceWith({ staleAfterSec: 120, batchSize: 50 });
  });

  it('registers nothing at all when disabled', () => {
    const { make, registry } = build({ 'reconcile.enabled': false });

    make().onModuleInit();

    expect(registry.addInterval).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs a sweep that found work and stays quiet on an idle one', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce(IDLE)
      .mockResolvedValueOnce({ ...IDLE, scanned: 2, recorded: 2 });
    const { make, info } = build({}, execute);
    const scheduler = make();
    info.mockClear();

    await scheduler.tick();
    expect(info).not.toHaveBeenCalled();

    await scheduler.tick();
    expect(info).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scanned: 2, recorded: 2 }),
      'reconciliation sweep completed',
    );
  });

  it('stays quiet on a tick another replica took', async () => {
    const { make, info, error } = build({}, vi.fn().mockResolvedValue(null));
    const scheduler = make();
    info.mockClear();

    await scheduler.tick();

    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<ReconcileTccSummary | null>, boolean]>([
    ['had nothing to look at', () => Promise.resolve(IDLE), true],
    ['reached Stripe for some', () => Promise.resolve({ ...IDLE, scanned: 2, deferred: 1, errors: 1 }), true],
    ['failed on every payment', () => Promise.resolve({ ...IDLE, scanned: 2, errors: 2 }), false],
    ['another replica ran', () => Promise.resolve(null), false],
    ['threw', () => Promise.reject(new Error('payments query failed')), false],
  ])('after a sweep that %s, tells the stale alert whether it worked', async (_case, sweep, worked) => {
    const { make, succeeded } = build({}, vi.fn(sweep));

    await make().tick();

    expect(succeeded).toHaveBeenCalledTimes(worked ? 1 : 0);
  });

  it('reads disputed and owed charges back on every tick, whatever became of the reconcile', async () => {
    const { make, refresh } = build({}, vi.fn().mockRejectedValue(new Error('database down')));

    await make().tick();

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('counts the reconcile as done though a charge could not be read back', async () => {
    const { make, refresh, error, succeeded } = build();
    refresh.mockRejectedValue(new Error('stripe down'));

    await make().tick();

    expect(succeeded).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('skips a tick while the previous sweep is still working', async () => {
    let release: () => void = () => {};
    const execute = vi.fn(() => new Promise<ReconcileTccSummary>((resolve) => (release = () => resolve(IDLE))));
    const scheduler = build({}, execute).make();

    const first = scheduler.tick();
    await scheduler.tick();

    expect(execute).toHaveBeenCalledOnce();
    release();
    await first;
  });

  // An unhandled rejection inside a timer callback takes the process down with it.
  it('swallows a sweep failure and frees the guard for the next tick', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('payments query failed'));
    const { make, error } = build({}, execute);
    const scheduler = make();

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledOnce();

    await scheduler.tick();
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

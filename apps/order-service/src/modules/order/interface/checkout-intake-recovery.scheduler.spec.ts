import type { SchedulerRegistry } from '@nestjs/schedule';
import type { ClsService } from 'nestjs-cls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShutdownService, ShutdownStep } from '@jcool/platform/health';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { RecoverCheckoutIntakesUseCase, RecoverySummary } from '../application/use-cases';
import { CheckoutIntakeRecoveryScheduler } from './checkout-intake-recovery.scheduler';

const INTERVAL_MS = 5_000;
const IDLE: RecoverySummary = { expired: 0, resumed: 0, taken: 0, failed: 0 };

function build({ recovery = true, queue = true, execute = vi.fn().mockResolvedValue(IDLE) } = {}) {
  const registry = { addInterval: vi.fn(), deleteInterval: vi.fn(), doesExist: vi.fn().mockReturnValue(true) };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const registerStep = vi.fn<(step: ShutdownStep) => void>();
  const scheduler = new CheckoutIntakeRecoveryScheduler(
    { execute } as unknown as RecoverCheckoutIntakesUseCase,
    fakeConfigService({
      checkoutIntake: { enabled: queue, recovery: { enabled: recovery, intervalMs: INTERVAL_MS } },
    }),
    registry as unknown as SchedulerRegistry,
    { run: (fn: () => unknown) => fn(), set: vi.fn() } as unknown as ClsService,
    { registerStep } as unknown as ShutdownService,
    fakePinoLogger(logger),
  );
  return { scheduler, logger, execute, stop: () => registerStep.mock.calls[0][0].run() };
}

describe('CheckoutIntakeRecoveryScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // What was accepted before the queue was turned off still has to end.
  it.each([true, false])('recovers every period with the queue turned on or off (%s)', async (queue) => {
    const { scheduler, execute } = build({ queue });

    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    expect(execute).toHaveBeenCalledOnce();
  });

  it('starts no timer when disabled', async () => {
    const { scheduler, execute } = build({ recovery: false });

    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);

    expect(execute).not.toHaveBeenCalled();
  });

  it('skips a tick while the previous one is still running', async () => {
    let finish!: () => void;
    const execute = vi.fn(() => new Promise<RecoverySummary>((resolve) => (finish = () => resolve(IDLE))));
    const { scheduler } = build({ execute });

    const first = scheduler.tick();
    await scheduler.tick();
    finish();
    await first;

    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'waits at shutdown for the pass under way', passMs: 1_000, stopsAfterMs: 1_000 },
    { name: 'does not wait at shutdown for a pass that hangs', passMs: 60_000, stopsAfterMs: 2_000 },
  ])('$name, and starts no other', async ({ passMs, stopsAfterMs }) => {
    const execute = vi.fn(() => new Promise<RecoverySummary>((resolve) => setTimeout(() => resolve(IDLE), passMs)));
    const { scheduler, stop } = build({ execute });
    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    const startedAt = Date.now();

    let stoppedAfterMs: number | undefined;
    void Promise.resolve(stop()).then(() => (stoppedAfterMs = Date.now() - startedAt));
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 20);

    expect(stoppedAfterMs).toBe(stopsAfterMs);
    expect(execute).toHaveBeenCalledOnce();
  });

  // An unhandled rejection in a timer would take the process down.
  it('logs a failed tick and keeps the schedule', async () => {
    const execute = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(IDLE);
    const { scheduler, logger } = build({ execute });

    await scheduler.tick();
    await scheduler.tick();

    expect(logger.error).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

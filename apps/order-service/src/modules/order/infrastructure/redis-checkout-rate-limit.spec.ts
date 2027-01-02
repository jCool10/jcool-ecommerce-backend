import type { Counter } from 'prom-client';
import { describe, expect, it, vi } from 'vitest';
import type { RedisService } from '@jcool/platform/redis';
import type { CircuitBreakerFactory } from '@jcool/platform/resilience';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { RedisCheckoutRateLimit } from './redis-checkout-rate-limit';

function build(admitPerSec: number) {
  const checkoutRate = vi.fn().mockResolvedValue(0);
  const inc = vi.fn();
  const limit = new RedisCheckoutRateLimit(
    { getClient: () => ({ defineCommand: vi.fn(), checkoutRate }) } as unknown as RedisService,
    { create: () => ({ run: (call: () => unknown) => call() }) } as unknown as CircuitBreakerFactory,
    fakeConfigService({ checkoutSaga: { admitPerSec } }),
    { inc } as unknown as Counter<string>,
    fakePinoLogger({ warn: vi.fn() }),
  );
  return { limit, checkoutRate, inc };
}

describe('RedisCheckoutRateLimit', () => {
  it('admits everything without asking Redis when the limit is 0', async () => {
    const { limit, checkoutRate } = build(0);

    expect(await limit.hasRoom()).toBe(true);
    await limit.spend();
    expect(await limit.takeTurn(10)).toBe(true);

    expect(checkoutRate).not.toHaveBeenCalled();
  });

  it('has no room while Redis names a wait', async () => {
    const { limit, checkoutRate } = build(8);
    checkoutRate.mockResolvedValue(40);

    expect(await limit.hasRoom()).toBe(false);

    expect(checkoutRate).toHaveBeenCalledExactlyOnceWith('checkout:rate', 8, 3_000, 'look');
  });

  it('waits as long as Redis says and then takes the turn', async () => {
    const { limit, checkoutRate } = build(8);
    checkoutRate.mockResolvedValueOnce(30);
    const startedAt = performance.now();

    expect(await limit.takeTurn(1_000)).toBe(true);

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(28);
    expect(checkoutRate).toHaveBeenCalledTimes(2);
  });

  it('gives up at once on a turn that would come too late', async () => {
    const { limit, checkoutRate } = build(8);
    checkoutRate.mockResolvedValue(60_000);

    expect(await limit.takeTurn(1_000)).toBe(false);

    expect(checkoutRate).toHaveBeenCalledOnce();
  });

  it('asks for one turn at a time, in the order they were asked for', async () => {
    const { limit, checkoutRate } = build(8);
    let asking = 0;
    checkoutRate.mockImplementation(async () => {
      asking += 1;
      expect(asking).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 2));
      asking -= 1;
      return 0;
    });
    const served: number[] = [];

    await Promise.all([1, 2, 3].map((n) => limit.takeTurn(1_000).then(() => served.push(n))));

    expect(served).toEqual([1, 2, 3]);
  });

  it('keeps queued checkouts to the rate by itself while Redis is down, and lets the others in', async () => {
    const { limit, checkoutRate } = build(50);
    checkoutRate.mockRejectedValue(new Error('down'));
    const startedAt = performance.now();

    expect(await limit.hasRoom()).toBe(true);
    await Promise.all([1, 2, 3].map(() => limit.takeTurn(1_000)));

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(3 * 20 - 5);
  });

  it('counts a refusal by what refused it', () => {
    const { limit, inc } = build(8);

    limit.recordRefusal('rate');
    limit.recordRefusal('queue');

    expect(inc.mock.calls).toEqual([[{ limit: 'rate' }], [{ limit: 'queue' }]]);
  });
});

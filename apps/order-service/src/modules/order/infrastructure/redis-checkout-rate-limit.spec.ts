import type { Counter } from 'prom-client';
import { describe, expect, it, vi } from 'vitest';
import type { RedisService } from '@jcool/platform/redis';
import type { CircuitBreakerFactory } from '@jcool/platform/resilience';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { RedisCheckoutRateLimit } from './redis-checkout-rate-limit';

function build(admitPerSec: number) {
  const checkoutRate = vi.fn().mockResolvedValue(0);
  const limit = new RedisCheckoutRateLimit(
    { getClient: () => ({ defineCommand: vi.fn(), checkoutRate }) } as unknown as RedisService,
    { create: () => ({ run: (call: () => unknown) => call() }) } as unknown as CircuitBreakerFactory,
    fakeConfigService({ checkoutSaga: { admitPerSec } }),
    { inc: vi.fn() } as unknown as Counter<string>,
    fakePinoLogger({ warn: vi.fn() }),
  );
  return { limit, checkoutRate };
}

describe('RedisCheckoutRateLimit', () => {
  it('admits everything without asking Redis when the limit is 0', async () => {
    const { limit, checkoutRate } = build(0);

    expect(await limit.hasRoom()).toBe(true);
    await limit.spend();

    expect(checkoutRate).not.toHaveBeenCalled();
  });

  it('takes the answer of Redis when a limit is set', async () => {
    const { limit, checkoutRate } = build(8);

    expect(await limit.hasRoom()).toBe(false);

    expect(checkoutRate).toHaveBeenCalledExactlyOnceWith('checkout:rate', 8, 3_000, 0);
  });
});

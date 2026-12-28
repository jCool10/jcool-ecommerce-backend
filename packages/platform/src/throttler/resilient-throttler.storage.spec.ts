import type { ThrottlerStorage } from '@nestjs/throttler';
import { ClsServiceManager } from 'nestjs-cls';
import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { CircuitBreakerFactory } from '../resilience';
import { useInMemoryTracer } from '../testing/in-memory-tracer';
import { ResilientThrottlerStorage, THROTTLER_REDIS_BREAKER } from './resilient-throttler.storage';

const RESET_MS = 100;
// Recognisable, so an answer is told apart from the in-process counter's.
const FROM_REDIS = { totalHits: 41, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 };

type Increment = ThrottlerStorage['increment'];

function build(redis: Increment, breaker: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    'resilience.breaker.enabled': true,
    'resilience.breaker.timeoutMs': 5_000,
    'resilience.breaker.errorThresholdPercentage': 50,
    'resilience.breaker.resetTimeoutMs': RESET_MS,
    'resilience.breaker.rollingWindowMs': 2_000,
    'resilience.breaker.volumeThreshold': 2,
    ...breaker,
  };
  const metrics = fakeMetricsPort();
  const breakers = new CircuitBreakerFactory(
    fakeConfigService(values),
    metrics,
    fakePinoLogger(),
    ClsServiceManager.getClsService(),
  );
  const increment = vi.fn<Increment>(redis);
  const storage = new ResilientThrottlerStorage({ increment }, breakers);
  const hit = (limit = 100) => storage.increment('k', 60_000, limit, 60_000, 'default');
  return { hit, increment, metrics };
}

const refused = () => Promise.reject(new Error('Connection is closed.'));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('ResilientThrottlerStorage', () => {
  const exporter = useInMemoryTracer();

  it('answers from Redis while it is healthy, without a span per request', async () => {
    const { hit, increment } = build(() => Promise.resolve(FROM_REDIS));

    await expect(hit()).resolves.toEqual(FROM_REDIS);

    expect(increment).toHaveBeenCalledWith('k', 60_000, 100, 60_000, 'default');
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it.each([
    ['is unreachable', 'Connection is closed.'],
    ['is full', "OOM command not allowed when used memory > 'maxmemory'."],
  ])('counts in process, and still enforces the limit, when Redis %s', async (_case, message) => {
    const { hit } = build(() => Promise.reject(new Error(message)));

    await expect(hit(2)).resolves.toMatchObject({ totalHits: 1, isBlocked: false });
    await expect(hit(2)).resolves.toMatchObject({ totalHits: 2, isBlocked: false });
    await expect(hit(2)).resolves.toMatchObject({ totalHits: 3, isBlocked: true, timeToBlockExpire: 60 });
  });

  it('stops waiting on a hung Redis well before its one-second command timeout', async () => {
    const { hit, metrics } = build(() => new Promise(() => undefined));
    const startedAt = performance.now();

    await expect(hit()).resolves.toMatchObject({ totalHits: 1 });

    expect(performance.now() - startedAt).toBeLessThan(800);
    expect(metrics.recordBreakerCall).toHaveBeenCalledWith(THROTTLER_REDIS_BREAKER, 'timeout');
  });

  it('leaves Redis alone while the circuit is open, and returns to it once it closes', async () => {
    const { hit, increment } = build(refused);
    await hit();
    await hit();
    const callsWhenOpened = increment.mock.calls.length;

    await expect(hit()).resolves.toMatchObject({ totalHits: 3 });
    expect(increment).toHaveBeenCalledTimes(callsWhenOpened);

    increment.mockResolvedValue(FROM_REDIS);
    await sleep(RESET_MS + 40);

    await expect(hit()).resolves.toEqual(FROM_REDIS);
    await expect(hit()).resolves.toEqual(FROM_REDIS);
  });

  it('still falls back with the breakers switched off', async () => {
    const { hit } = build(refused, { 'resilience.breaker.enabled': false });

    await expect(hit()).resolves.toMatchObject({ totalHits: 1 });
  });
});

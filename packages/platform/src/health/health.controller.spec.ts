import { ServiceUnavailableException } from '@nestjs/common';
import { HealthIndicatorService, TerminusModule } from '@nestjs/terminus';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HealthController } from './health.controller';
import { DrizzleHealthIndicator, RedisHealthIndicator, ShutdownHealthIndicator } from './indicators';
import { ReadinessCheckRegistry } from './readiness-check.registry';

type Probe = (name: string) => void;

async function build(register: (registry: ReadinessCheckRegistry, probe: Probe) => void = () => undefined) {
  const order: string[] = [];
  const probe: Probe = (name) => order.push(name);
  const down = new Set<string>();
  const indicators = new HealthIndicatorService();
  const builtIn = (name: string) => ({
    isHealthy: (key: string) => {
      probe(name);
      const indicator = indicators.check(key);
      return Promise.resolve(down.has(name) ? indicator.down() : indicator.up());
    },
  });

  const moduleRef = await Test.createTestingModule({
    imports: [TerminusModule.forRoot({ logger: false })],
    controllers: [HealthController],
    providers: [
      ReadinessCheckRegistry,
      { provide: ShutdownHealthIndicator, useValue: builtIn('shutdown') },
      { provide: DrizzleHealthIndicator, useValue: builtIn('database') },
      { provide: RedisHealthIndicator, useValue: builtIn('redis') },
    ],
  }).compile();
  register(moduleRef.get(ReadinessCheckRegistry), probe);
  return { controller: moduleRef.get(HealthController), order, down };
}

describe('HealthController', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The route is public and never rate-limited, so its cost must not follow its traffic.
  it('reaches the dependencies once a second however often it is called', async () => {
    vi.useFakeTimers();
    const { controller, order } = await build((registry, probe) => {
      registry.register({ name: 'temporal', check: () => Promise.resolve(probe('temporal')) });
    });
    const dependencies = () => order.filter((name) => name !== 'shutdown');

    await Promise.all(Array.from({ length: 50 }, () => controller.ready()));
    for (let call = 0; call < 50; call++) await controller.ready();
    expect(dependencies()).toEqual(['database', 'redis', 'temporal']);

    vi.advanceTimersByTime(1_000);
    await controller.ready();
    expect(dependencies()).toHaveLength(6);
  });

  it('does not start a second round while a slow one is still out', async () => {
    vi.useFakeTimers();
    let answer: () => void = () => undefined;
    const check = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    const { controller } = await build((registry) => registry.register({ name: 'temporal', check }));

    const first = controller.ready();
    vi.advanceTimersByTime(3_000);
    const second = controller.ready();
    answer();

    await Promise.all([first, second]);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('reports a shutdown at once, not when the shared round expires', async () => {
    const { controller, down } = await build();
    await controller.ready();

    down.add('shutdown');

    await expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('checks exactly shutdown, database and redis when nothing registered', async () => {
    const { controller, order } = await build();

    const result = await controller.ready();

    expect(order).toEqual(['shutdown', 'database', 'redis']);
    expect(Object.keys(result.details)).toEqual(['shutdown', 'database', 'redis']);
  });

  it('runs the registered checks after the built-in three', async () => {
    const { controller, order } = await build((registry, probe) => {
      registry.register({ name: 'temporal', check: () => Promise.resolve(probe('temporal')) });
    });

    const result = await controller.ready();

    expect(order).toEqual(['shutdown', 'database', 'redis', 'temporal']);
    expect(result.details.temporal).toEqual({ status: 'up' });
  });

  it('reports down, with the reason, when a registered check fails', async () => {
    const { controller } = await build((registry) => {
      registry.register({ name: 'temporal', check: () => Promise.reject(new Error('temporal unreachable')) });
    });

    const failure = await controller.ready().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ServiceUnavailableException);
    expect((failure as ServiceUnavailableException).getResponse()).toMatchObject({
      status: 'error',
      error: { temporal: { status: 'down', message: 'temporal unreachable' } },
    });
  });

  it('never runs a registered check on liveness', async () => {
    const { controller, order } = await build((registry, probe) => {
      registry.register({ name: 'temporal', check: () => Promise.resolve(probe('temporal')) });
    });

    await controller.live();

    expect(order).toEqual([]);
  });
});

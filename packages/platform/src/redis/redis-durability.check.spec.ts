import { EventEmitter } from 'node:events';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { ReadinessCheckRegistry } from '../health/readiness-check.registry';
import { RedisDurabilityCheck } from './redis-durability.check';
import type { RedisService } from './redis.service';

class FakeRedisClient extends EventEmitter {
  status = 'ready';
  policy = 'noeviction';
  aof = '1';
  failure: Error | undefined;

  info(): Promise<string> {
    if (this.failure) return Promise.reject(this.failure);
    return Promise.resolve(
      ['# Memory', `maxmemory_policy:${this.policy}`, '', '# Persistence', `aof_enabled:${this.aof}`, ''].join('\r\n'),
    );
  }

  connect(): void {
    this.status = 'ready';
    this.emit('ready');
  }
}

function build(client: FakeRedisClient) {
  const registry = new ReadinessCheckRegistry();
  const error = vi.fn();
  const check = new RedisDurabilityCheck(
    { getClient: () => client } as unknown as RedisService,
    registry,
    fakePinoLogger({ error }),
  );
  const readiness = () => registry.all()[0].check();
  return { check, readiness, error };
}

async function bootWithoutRedis(client: FakeRedisClient) {
  vi.useFakeTimers();
  client.status = 'connecting';
  const built = build(client);
  const booting = built.check.onModuleInit();
  await vi.advanceTimersByTimeAsync(10_000);
  await booting;
  return built;
}

describe('RedisDurabilityCheck', () => {
  afterEach(() => vi.useRealTimers());

  it('refuses a Redis that evicts keys under memory pressure', async () => {
    const client = new FakeRedisClient();
    client.policy = 'allkeys-lru';

    await expect(build(client).check.onModuleInit()).rejects.toThrow(/maxmemory-policy is allkeys-lru/);
  });

  it('waits for a connection still being made, then reports ready', async () => {
    const client = new FakeRedisClient();
    client.status = 'connecting';
    const { check, readiness } = build(client);
    const booting = check.onModuleInit();

    client.connect();

    await expect(booting).resolves.toBeUndefined();
    await expect(readiness()).resolves.toBeUndefined();
  });

  it('boots without Redis, out of rotation until it is back and checked', async () => {
    const client = new FakeRedisClient();
    client.failure = new Error('Connection is closed.');
    const { readiness, error } = await bootWithoutRedis(client);

    await expect(readiness()).rejects.toThrow(/not verified/);

    client.failure = undefined;
    client.connect();
    await vi.advanceTimersByTimeAsync(0);

    await expect(readiness()).resolves.toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });

  it('stays out of rotation, and says why, when the Redis that comes back would lose auth state', async () => {
    const client = new FakeRedisClient();
    const { readiness, error } = await bootWithoutRedis(client);
    client.aof = '0';

    client.connect();
    await vi.advanceTimersByTimeAsync(0);

    // The readiness body is public, so only the log names the setting.
    await expect(readiness()).rejects.toThrow(/^redis cannot hold auth state$/);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('appendonly is off'));

    // Fixed with CONFIG SET, which reconnects nobody.
    client.aof = '1';
    await expect(readiness()).resolves.toBeUndefined();
  });

  it('boots when Redis connects but cannot answer INFO', async () => {
    const client = new FakeRedisClient();
    client.failure = new Error('Command timed out');
    const { check, readiness } = build(client);

    await expect(check.onModuleInit()).resolves.toBeUndefined();
    await expect(readiness()).rejects.toThrow(/not verified/);

    client.failure = undefined;
    await expect(readiness()).resolves.toBeUndefined();
  });

  it('checks again after a reconnect, since the Redis behind it may have changed', async () => {
    const client = new FakeRedisClient();
    const { check, readiness } = build(client);
    await check.onModuleInit();
    client.policy = 'allkeys-lru';

    client.connect();

    await expect(readiness()).rejects.toThrow(/cannot hold auth state/);
  });

  it('stops listening on shutdown', async () => {
    const client = new FakeRedisClient();
    const { check } = build(client);
    await check.onModuleInit();
    expect(client.listenerCount('ready')).toBe(1);

    check.onApplicationShutdown();

    expect(client.listenerCount('ready')).toBe(0);
  });
});

import { EventEmitter } from 'node:events';
import { ReplyError } from 'ioredis';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { ReadinessCheckRegistry } from '../health/readiness-check.registry';
import { RedisDurabilityCheck, RedisEventDurabilityCheck } from './redis-durability.check';
import type { RedisService } from './redis.service';

class FakeRedisClient extends EventEmitter {
  status = 'ready';
  policy = 'noeviction';
  aof = '1';
  fsync = 'always';
  failure: Error | undefined;
  configFailure: Error | undefined;
  readonly config = vi.fn(() =>
    this.configFailure ? Promise.reject(this.configFailure) : Promise.resolve(['appendfsync', this.fsync]),
  );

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

function build(client: FakeRedisClient, Check = RedisDurabilityCheck) {
  const registry = new ReadinessCheckRegistry();
  const error = vi.fn();
  const warn = vi.fn();
  const check = new Check(
    { getClient: () => client } as unknown as RedisService,
    registry,
    fakePinoLogger({ error, warn }),
  );
  const readiness = () => registry.all()[0].check();
  return { check, readiness, error, warn };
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
    await expect(readiness()).rejects.toThrow(/^redis would lose state it holds$/);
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

    await expect(readiness()).rejects.toThrow(/would lose state it holds/);
  });

  it('does not ask how often Redis writes to disk when the service publishes no events', async () => {
    const client = new FakeRedisClient();
    client.fsync = 'everysec';

    await expect(build(client).check.onModuleInit()).resolves.toBeUndefined();

    expect(client.config).not.toHaveBeenCalled();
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

describe('RedisEventDurabilityCheck', () => {
  it.each(['everysec', 'no'])('refuses a Redis that answers before the write is on disk (%s)', async (fsync) => {
    const client = new FakeRedisClient();
    client.fsync = fsync;

    await expect(build(client, RedisEventDurabilityCheck).check.onModuleInit()).rejects.toThrow(
      `appendfsync is ${fsync}, not always`,
    );
  });

  it('boots on a Redis that writes to disk before it answers', async () => {
    const { check, readiness, warn } = build(new FakeRedisClient(), RedisEventDurabilityCheck);

    await expect(check.onModuleInit()).resolves.toBeUndefined();

    await expect(readiness()).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('boots with a warning when Redis does not let it read the setting', async () => {
    const client = new FakeRedisClient();
    const Refusal = ReplyError as new (message: string) => Error;
    client.configFailure = new Refusal("NOPERM User jcool has no permissions to run the 'config|get' command");
    const { check, readiness, warn } = build(client, RedisEventDurabilityCheck);

    await expect(check.onModuleInit()).resolves.toBeUndefined();

    await expect(readiness()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('appendfsync'));
  });

  it('is not ready while the setting could not be asked for', async () => {
    const client = new FakeRedisClient();
    client.configFailure = new Error('Command timed out');
    const { check, readiness } = build(client, RedisEventDurabilityCheck);

    await expect(check.onModuleInit()).resolves.toBeUndefined();
    await expect(readiness()).rejects.toThrow(/not verified/);

    client.configFailure = undefined;
    await expect(readiness()).resolves.toBeUndefined();
  });
});

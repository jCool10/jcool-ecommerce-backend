import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REDIS_IMAGE } from '../setup/global-setup';
import { createTestApp } from '../setup/test-app.factory';

// The setting is what is checked, because killing Redis cannot tell `everysec` from `always`: what it
// wrote is in the page cache and outlives the process. Only the machine losing power would.
describe('Booting against a Redis that writes to disk once a second (integration)', () => {
  let redis: StartedRedisContainer;

  beforeAll(async () => {
    redis = await new RedisContainer(REDIS_IMAGE)
      .withCommand(['redis-server', '--appendonly', 'yes', '--appendfsync', 'everysec'])
      .start();
  }, 120_000);

  afterAll(async () => {
    await redis?.stop();
  });

  it('refuses it, since an event Redis has taken could still be lost', async () => {
    await expect(createTestApp({ REDIS_URL: redis.getConnectionUrl() })).rejects.toThrow(
      /Redis would lose state it holds: appendfsync is everysec, not always/,
    );
  });

  it('boots when Redis does not let it read the setting', async () => {
    await redis.executeCliCmd('ACL', ['SETUSER', 'managed', 'on', '>pw', '~*', '&*', '+@all', '-config']);
    const url = new URL(redis.getConnectionUrl());
    url.username = 'managed';
    url.password = 'pw';

    const app = await createTestApp({ REDIS_URL: url.toString() });

    await app.close();
  });
});

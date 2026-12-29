import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { describe, expect, it, vi } from 'vitest';
import { redisServiceWith } from '@shared/testing/redis-service.double';
import { CacheService } from './cache.service';

const DOWN = new Error("Stream isn't writeable and enableOfflineQueue options is false");

function build() {
  const client = { get: vi.fn(), set: vi.fn(), eval: vi.fn() };
  return { cache: new CacheService(redisServiceWith(client), fakePinoLogger()), client };
}

describe('CacheService', () => {
  it('tells a miss from an outage', async () => {
    const { cache, client } = build();
    client.get.mockResolvedValueOnce(null).mockRejectedValueOnce(DOWN);

    expect([await cache.read('k'), await cache.read('k')]).toEqual([{ status: 'miss' }, { status: 'error' }]);
  });

  it('reads an unparseable payload as a miss', async () => {
    const { cache, client } = build();
    client.get.mockResolvedValue('{not json');

    await expect(cache.read('k')).resolves.toEqual({ status: 'miss' });
  });

  // The shared instance runs `noeviction`: full, it refuses writes and keeps answering reads.
  it('reports a write that could not land as failed instead of throwing', async () => {
    const { cache, client } = build();
    client.set
      .mockRejectedValueOnce(DOWN)
      .mockRejectedValueOnce(new Error("OOM command not allowed when used memory > 'maxmemory'."));

    expect([
      await cache.write('k', { a: 1 }, 60),
      await cache.writeMs('k', { a: 1 }, 60_000),
      await cache.write('k', { total: 1n }, 60),
    ]).toEqual([false, false, false]);
  });

  it('creates an unset value only if no one else has, and answers with the one that landed', async () => {
    const { cache, client } = build();
    client.get.mockResolvedValueOnce(null).mockResolvedValueOnce('theirs').mockResolvedValueOnce('theirs');

    expect([await cache.readOrCreate('k', 'mine'), await cache.readOrCreate('k', 'mine')]).toEqual([
      'theirs',
      'theirs',
    ]);
    expect(client.set).toHaveBeenCalledExactlyOnceWith('k', 'mine', 'NX');
  });

  it('answers null rather than a value Redis does not hold', async () => {
    const { cache, client } = build();
    client.get.mockRejectedValueOnce(DOWN).mockResolvedValue(null);
    client.set.mockRejectedValue(new Error("OOM command not allowed when used memory > 'maxmemory'."));

    expect([await cache.readOrCreate('k', 'mine'), await cache.readOrCreate('k', 'mine')]).toEqual([null, null]);
  });

  it('reports a replacement Redis did not take', async () => {
    const { cache, client } = build();
    client.eval.mockRejectedValueOnce(DOWN).mockResolvedValueOnce('v-1.2');

    expect([await cache.replaceStamped('k', 'v'), await cache.replaceStamped('k', 'v')]).toEqual([null, 'v-1.2']);
  });
});

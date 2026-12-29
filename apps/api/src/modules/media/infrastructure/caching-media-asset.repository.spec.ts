import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalCacheFactory } from '@shared/cache';
import type { DrizzleDB } from '@shared/infrastructure/database';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { CachingMediaAssetRepository } from './caching-media-asset.repository';
import { DrizzleMediaAssetRepository } from './drizzle-media-asset.repository';

function build(enabled = true) {
  const read = vi
    .spyOn(DrizzleMediaAssetRepository.prototype, 'findStorageKeys')
    .mockImplementation((ids) =>
      Promise.resolve(ids.filter((id) => id !== 'gone').map((id) => ({ id, storageKey: `media/${id}.png` }))),
    );
  const localCaches = new LocalCacheFactory(
    fakeConfigService({ 'cache.l1Enabled': enabled, 'cache.l1MaxEntries': 10 }),
  );
  return { repository: new CachingMediaAssetRepository({} as DrizzleDB, localCaches), read };
}

describe('CachingMediaAssetRepository', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks Postgres only for the ids it has not seen, a missing one every time', async () => {
    const { repository, read } = build();

    await repository.findStorageKeys(['a', 'gone']);
    const keys = await repository.findStorageKeys(['a', 'b', 'gone']);
    await repository.findStorageKeys(['a', 'b']);

    expect(new Map(keys.map(({ id, storageKey }) => [id, storageKey]))).toEqual(
      new Map([
        ['a', 'media/a.png'],
        ['b', 'media/b.png'],
      ]),
    );
    expect(read.mock.calls).toEqual([[['a', 'gone']], [['b', 'gone']]]);
  });

  it('forgets an asset once it is deleted', async () => {
    const { repository, read } = build();
    vi.spyOn(DrizzleMediaAssetRepository.prototype, 'deleteClaimed').mockResolvedValue(true);

    await repository.findStorageKeys(['a']);
    await repository.deleteClaimed('a');
    await repository.findStorageKeys(['a']);

    expect(read).toHaveBeenCalledTimes(2);
  });

  it('asks Postgres every time while the local cache is off', async () => {
    const { repository, read } = build(false);

    await repository.findStorageKeys(['a']);
    await repository.findStorageKeys(['a']);

    expect(read).toHaveBeenCalledTimes(2);
  });
});

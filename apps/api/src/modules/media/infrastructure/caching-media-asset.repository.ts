import { Inject, Injectable } from '@nestjs/common';
import { LocalCacheFactory, type LocalCacheStore } from '@shared/cache';
import { DRIZZLE, type DrizzleDB } from '@shared/infrastructure/database';
import { DrizzleMediaAssetRepository } from './drizzle-media-asset.repository';

// Far more than the catalog's limit: a list page is one entry there and one per image here.
const MAX_KEYS = 10_000;

/**
 * Remembers which object an asset id names. A row never changes its key, so there is nothing to
 * invalidate; one that is deleted was detached from its product `MEDIA_READY_TTL_SEC` before.
 */
@Injectable()
export class CachingMediaAssetRepository extends DrizzleMediaAssetRepository {
  private readonly storageKeys: LocalCacheStore<string>;

  constructor(@Inject(DRIZZLE) db: DrizzleDB, localCaches: LocalCacheFactory) {
    super(db);
    this.storageKeys = localCaches.create('media_key', MAX_KEYS);
  }

  override async findStorageKeys(ids: string[]): Promise<{ id: string; storageKey: string }[]> {
    const known = ids.flatMap((id) => {
      const storageKey = this.storageKeys.get(id);
      return storageKey === undefined ? [] : [{ id, storageKey }];
    });
    if (known.length === ids.length) return known;

    const knownIds = new Set(known.map(({ id }) => id));
    const read = await super.findStorageKeys(ids.filter((id) => !knownIds.has(id)));
    for (const { id, storageKey } of read) this.storageKeys.set(id, storageKey);
    return [...known, ...read];
  }

  override async deleteClaimed(id: string): Promise<boolean> {
    this.storageKeys.delete(id);
    return super.deleteClaimed(id);
  }
}

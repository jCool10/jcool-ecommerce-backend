import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CacheName } from '@jcool/metrics-port';
import { LocalCacheStore } from './local-cache.store';

/** Hands out this process's local caches, empty ones while `CACHE_L1_ENABLED` is off. */
@Injectable()
export class LocalCacheFactory {
  private readonly enabled: boolean;
  private readonly maxWeight: number;
  private readonly stores = new Map<CacheName, LocalCacheStore<NonNullable<unknown>>>();

  constructor(config: ConfigService) {
    this.enabled = config.getOrThrow<boolean>('cache.l1Enabled');
    this.maxWeight = config.getOrThrow<number>('cache.l1MaxEntries');
  }

  create<V extends NonNullable<unknown>>(name: CacheName, maxWeight = this.maxWeight): LocalCacheStore<V> {
    const store = new LocalCacheStore<V>(this.enabled ? maxWeight : 0);
    this.stores.set(name, store);
    return store;
  }

  weights(): [CacheName, number][] {
    return [...this.stores].map(([name, store]) => [name, store.weight]);
  }
}

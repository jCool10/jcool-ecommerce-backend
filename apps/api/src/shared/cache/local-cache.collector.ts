import type { Provider } from '@nestjs/common';
import { makeGaugeProvider } from '@willsoto/nestjs-prometheus';
import type { Gauge } from 'prom-client';
import { LocalCacheFactory } from './local-cache.factory';

export const CACHE_LOCAL_ENTRIES = 'cache_local_entries';

export const LOCAL_CACHE_ENTRIES_PROVIDER: Provider = makeGaugeProvider({
  name: CACHE_LOCAL_ENTRIES,
  help: 'Entries held in this process by each local cache, a catalog page counting once per product on it. 0 while CACHE_L1_ENABLED is off.',
  labelNames: ['cache'],
  inject: [LocalCacheFactory],
  collect(this: Gauge<string>, localCaches: LocalCacheFactory) {
    for (const [cache, weight] of localCaches.weights()) this.set({ cache }, weight);
  },
});

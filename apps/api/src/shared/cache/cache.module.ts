import { Module } from '@nestjs/common';
import { CacheService } from './cache.service';
import { GenerationTracker } from './generation-tracker';
import { LOCAL_CACHE_ENTRIES_PROVIDER } from './local-cache.collector';
import { LocalCacheFactory } from './local-cache.factory';
import { SingleFlightLock } from './single-flight.lock';
import { SwrCacheService } from './swr-cache.service';

// Deliberately not @Global: importing it keeps the set of cache-aware modules visible in the wiring.
@Module({
  providers: [
    CacheService,
    GenerationTracker,
    LocalCacheFactory,
    SingleFlightLock,
    SwrCacheService,
    LOCAL_CACHE_ENTRIES_PROVIDER,
  ],
  exports: [CacheService, GenerationTracker, LocalCacheFactory, SingleFlightLock, SwrCacheService],
})
export class CacheModule {}

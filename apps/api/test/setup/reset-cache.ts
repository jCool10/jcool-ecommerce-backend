import type { INestApplication } from '@nestjs/common';
import { CATALOG_CACHE_VERSION_KEY } from '../../src/modules/product/infrastructure/catalog/catalog-cache.keys';
import { GenerationTracker } from '../../src/shared/cache';

/**
 * `resetDatabase` truncates Postgres only, and fixtures insert straight through Drizzle (bypassing
 * the admin path that would invalidate), so without this a suite reads the previous test's rows
 * out of the cache.
 *
 * Throws where an admin write would carry on: a reset issued while a Redis-outage test's client is
 * still reconnecting has to fail the hook, not leave the old entries in place.
 */
export async function resetCatalogCache(app: INestApplication): Promise<void> {
  if (!(await app.get(GenerationTracker).renew(CATALOG_CACHE_VERSION_KEY))) {
    throw new Error('Redis did not take the new catalog generation');
  }
}

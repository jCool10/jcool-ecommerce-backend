import type { ThrottlerStorage } from '@nestjs/throttler';
import type { CircuitBreakerFactory, OutboundCall } from '../resilience';
import { LocalThrottleCounter, type ThrottleRecord } from './local-throttle-counter';

export const THROTTLER_REDIS_BREAKER = 'throttler_redis';

// The limiter runs ahead of every request, once per tier, so it cannot wait out the shared client's
// one-second command timeout.
const REDIS_TIMEOUT_MS = 250;

/**
 * Counts in Redis, and in this process whenever Redis cannot answer: down, hung, or full and refusing
 * writes. Limits are then per replica, which is looser than shared ones but never off, and a public
 * route no longer fails because its limiter did.
 */
export class ResilientThrottlerStorage implements ThrottlerStorage {
  private readonly breaker: OutboundCall;
  private readonly local = new LocalThrottleCounter();

  constructor(
    private readonly redis: ThrottlerStorage,
    breakers: CircuitBreakerFactory,
  ) {
    this.breaker = breakers.create(THROTTLER_REDIS_BREAKER, { timeoutMs: REDIS_TIMEOUT_MS, traced: false });
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottleRecord> {
    try {
      return await this.breaker.run(() => this.redis.increment(key, ttl, limit, blockDuration, throttlerName));
    } catch {
      // The breaker logs and meters the outage; a line here would be one per request.
      return this.local.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }
}

import { ServiceUnavailableException } from '@nestjs/common';
import type { MetricsPort } from '@jcool/metrics-port';
import type { RedisService } from '@jcool/platform/redis';
import { SESSION_EPOCH_KEY_PREFIX, denylistKeysOf } from '../revocation-keys';
import type { SessionEpochReader } from '../session-epoch.port';
import type { TokenDenylistReader } from '../token-denylist.port';
import type { UserServiceClient } from './user-service.client';

const WHOLE_NUMBER = /^\d+$/;

/**
 * Read-only by construction: the user-service owns these keys and fills a missing one with a SET-max,
 * so a write from here could race a bump and lower an epoch.
 */
export class RedisSessionEpochReader implements SessionEpochReader {
  constructor(
    private readonly redis: RedisService,
    private readonly userService: Pick<UserServiceClient, 'sessionEpoch'>,
    private readonly metrics: MetricsPort,
  ) {}

  async current(userId: string): Promise<number | null> {
    const stored = await answered(this.redis.getClient().get(SESSION_EPOCH_KEY_PREFIX + userId));
    if (stored !== null) {
      this.metrics.recordSessionEpochLookup('hit');
      if (!WHOLE_NUMBER.test(stored)) throw new Error(`session epoch for ${userId} is not a whole number`);
      return Number(stored);
    }

    this.metrics.recordSessionEpochLookup('miss');
    return answered(this.userService.sessionEpoch(userId));
  }
}

export class RedisTokenDenylistReader implements TokenDenylistReader {
  constructor(private readonly redis: RedisService) {}

  async isDenylisted(jti: string, sid?: string): Promise<boolean> {
    return (await answered(this.redis.getClient().exists(denylistKeysOf(jti, sid)))) > 0;
  }
}

/** A token that cannot be checked is refused as an outage, which clients retry, not as a server bug. */
async function answered<T>(lookup: Promise<T>): Promise<T> {
  try {
    return await lookup;
  } catch (error) {
    throw new ServiceUnavailableException('Service unavailable', { cause: error });
  }
}

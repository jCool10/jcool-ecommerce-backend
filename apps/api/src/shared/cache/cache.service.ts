import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { RedisService } from '@jcool/platform/redis';
// The leaf module, never the barrel: a one-line error normalizer must not pull the interceptor,
// tracing and CLS graph into every service that logs a failure.
import { toError } from '@jcool/kernel';

const LOG_CONTEXT = 'CacheService';

// Stamped inside Redis because ioredis sends an unanswered command again after a reconnect: a plain
// SET could then put back a value that others have replaced since, and this one makes a new value.
const REPLACE_STAMPED_SCRIPT = `
local now = redis.call('time')
local value = ARGV[1] .. '-' .. now[1] .. '.' .. now[2]
redis.call('set', KEYS[1], value)
return value
`;

/**
 * `miss` and `error` are kept apart because a cold key and an unreachable Redis are different
 * incidents — folding them together hides an outage behind a plausible-looking miss rate.
 */
export type CacheRead<T> = { status: 'hit'; value: T } | { status: 'miss' } | { status: 'error' };

/**
 * Fail-open: no operation throws, so an outage degrades a read to a miss instead of a 500, but the
 * failure is reported in the return value rather than swallowed. `enableOfflineQueue: false` on the
 * client is what makes those failures immediate rather than a hang.
 */
@Injectable()
export class CacheService {
  constructor(
    private readonly redis: RedisService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  async read<T>(key: string): Promise<CacheRead<T>> {
    let raw: string | null;
    try {
      raw = await this.redis.getClient().get(key);
    } catch (caught) {
      this.warn('read', key, caught);
      return { status: 'error' };
    }
    if (raw === null) {
      return { status: 'miss' };
    }
    try {
      return { status: 'hit', value: JSON.parse(raw) as T };
    } catch (caught) {
      // Undecodable payload, not an outage: report it as a plain miss so the caller refills.
      this.warn('read', key, caught);
      return { status: 'miss' };
    }
  }

  /** `false` means Redis rejected the write: nothing is broken, but the cache is not absorbing load. */
  async write(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
    return this.set(key, value, 'EX', ttlSeconds);
  }

  /** Millisecond resolution: a jittered expiry needs finer granularity than a second. */
  async writeMs(key: string, value: unknown, ttlMs: number): Promise<boolean> {
    return this.set(key, value, 'PX', ttlMs);
  }

  /**
   * The string at `key`, first set to `candidate` when there is none. Callers racing on an unset key
   * all get the one that landed. `null` means Redis is unreachable or would not take the value.
   */
  async readOrCreate(key: string, candidate: string): Promise<string | null> {
    try {
      const client = this.redis.getClient();
      const current = await client.get(key);
      if (current) return current;
      await client.set(key, candidate, 'NX');
      return (await client.get(key)) || null;
    } catch (caught) {
      this.warn('readOrCreate', key, caught);
      return null;
    }
  }

  /**
   * Sets `key` to `prefix` plus Redis's clock, with no expiry, and answers with what it set. `null`
   * means Redis did not confirm it.
   */
  async replaceStamped(key: string, prefix: string): Promise<string | null> {
    try {
      return (await this.redis.getClient().eval(REPLACE_STAMPED_SCRIPT, 1, key, prefix)) as string;
    } catch (caught) {
      this.warn('replaceStamped', key, caught);
      return null;
    }
  }

  private async set(key: string, value: unknown, unit: 'EX' | 'PX', ttl: number): Promise<boolean> {
    try {
      // Serialization is inside the guard on purpose: an unserializable payload (a cycle, a bigint)
      // must degrade to an uncached read like any other failure, not throw into the caller.
      const client = this.redis.getClient();
      const payload = JSON.stringify(value);
      // Branched rather than passed through: ioredis types the expiry flag as a literal per overload.
      await (unit === 'EX' ? client.set(key, payload, 'EX', ttl) : client.set(key, payload, 'PX', ttl));
      return true;
    } catch (caught) {
      this.warn('write', key, caught);
      return false;
    }
  }

  private warn(op: string, key: string, caught: unknown): void {
    this.logger.warn({ op, key, err: toError(caught) }, 'cache operation failed');
  }
}

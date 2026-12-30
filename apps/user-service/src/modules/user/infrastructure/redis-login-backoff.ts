import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '@jcool/platform/redis';
import { CircuitBreakerFactory, type OutboundCall } from '@jcool/platform/resilience';
import { sha256Hex } from '../application';
import type { LoginAdmission, LoginAttempt, LoginBackoffPort } from '../application/ports';
import { clientNetwork } from './client-network';

const FAILURES_KEY_PREFIX = 'auth:login:failures:';
const NETWORKS_KEY_PREFIX = 'auth:login:networks:';

export const FREE_ATTEMPTS = 5;
const FIRST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 15 * 60_000;
// Any made-up address leaves a key in a Redis that never evicts, so they go soon. Sitting out the hour
// buys no more guesses in a day than waiting at the ceiling does.
const FAILURES_KEPT_MS = 3_600_000;
const NETWORK_KEPT_MS = 30 * 24 * 3_600_000;
const MAX_NETWORKS = 20;

export const LOGIN_BACKOFF_BREAKER = 'login_backoff_redis';
const REDIS_TIMEOUT_MS = 250;

const NOW = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;

// From the last free attempt on, each one closes the door for twice as long as the one before.
const ADMIT = `${NOW}
local seen = redis.call('ZSCORE', KEYS[2], ARGV[1])
if seen and tonumber(seen) > now - ${NETWORK_KEPT_MS} then return {1, 0} end

local state = redis.call('HMGET', KEYS[1], 'count', 'until')
local blockedUntil = tonumber(state[2] or 0)
if blockedUntil > now then return {0, blockedUntil - now} end

local count = tonumber(state[1] or 0) + 1
local wait = 0
if count >= ${FREE_ATTEMPTS} then
  wait = math.min(${FIRST_WAIT_MS} * 2 ^ (count - ${FREE_ATTEMPTS}), ${MAX_WAIT_MS})
end
redis.call('HSET', KEYS[1], 'count', count, 'until', string.format('%.0f', now + wait))
redis.call('PEXPIRE', KEYS[1], ${FAILURES_KEPT_MS})
return {1, 1}
`;

const REFUND = `
local count = tonumber(redis.call('HGET', KEYS[1], 'count') or 0)
if count > 1 then
  redis.call('HSET', KEYS[1], 'count', count - 1, 'until', 0)
else
  redis.call('DEL', KEYS[1])
end
`;

const TRUST = `${NOW}
redis.call('DEL', KEYS[1])
if ARGV[2] == '1' then redis.call('DEL', KEYS[2]) end
redis.call('ZADD', KEYS[2], string.format('%.0f', now), ARGV[1])
redis.call('ZREMRANGEBYRANK', KEYS[2], 0, ${-MAX_NETWORKS - 1})
redis.call('PEXPIRE', KEYS[2], ${NETWORK_KEPT_MS})
`;

const UNCOUNTED: LoginAdmission = { allowed: true, counted: false };

/** Emails and networks are stored hashed, so neither is readable from a dump or a key listing. */
@Injectable()
export class RedisLoginBackoff implements LoginBackoffPort {
  private readonly enabled: boolean;
  private readonly breaker: OutboundCall;

  constructor(
    private readonly redis: RedisService,
    breakers: CircuitBreakerFactory,
    config: ConfigService,
  ) {
    this.enabled = config.getOrThrow<boolean>('auth.loginBackoffEnabled');
    this.breaker = breakers.create(LOGIN_BACKOFF_BREAKER, { timeoutMs: REDIS_TIMEOUT_MS, traced: false });
  }

  async admit({ email, ip }: LoginAttempt): Promise<LoginAdmission> {
    const answer = await this.run<[allowed: number, detail: number]>(ADMIT, email, sha256Hex(clientNetwork(ip)));
    if (!answer) return UNCOUNTED;
    const [allowed, detail] = answer;
    return allowed === 1
      ? { allowed: true, counted: detail === 1 }
      : { allowed: false, retryAfterSec: Math.ceil(detail / 1000) };
  }

  async refund(email: string): Promise<void> {
    await this.run(REFUND, email);
  }

  async succeeded({ email, ip }: LoginAttempt): Promise<void> {
    await this.run(TRUST, email, sha256Hex(clientNetwork(ip)), '0');
  }

  async passwordReplaced({ email, ip }: LoginAttempt): Promise<void> {
    await this.run(TRUST, email, sha256Hex(clientNetwork(ip)), '1');
  }

  /** Null while switched off or unreachable; the breaker logs and meters an outage. */
  private async run<T>(script: string, email: string, ...args: string[]): Promise<T | null> {
    if (!this.enabled) return null;
    const account = sha256Hex(email);
    try {
      return await this.breaker.run(
        () =>
          this.redis
            .getClient()
            .eval(script, 2, FAILURES_KEY_PREFIX + account, NETWORKS_KEY_PREFIX + account, ...args) as Promise<T>,
      );
    } catch {
      return null;
    }
  }
}

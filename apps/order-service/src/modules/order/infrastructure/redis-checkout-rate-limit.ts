import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import type { Redis } from 'ioredis';
import { PinoLogger } from 'nestjs-pino';
import type { Counter } from 'prom-client';
import { createLogSampler } from '@jcool/platform/observability';
import { RedisService } from '@jcool/platform/redis';
import { CircuitBreakerFactory, type OutboundCall } from '@jcool/platform/resilience';
import type { CheckoutSagaConfig } from '../../../config/checkout-saga.config';
import type { CheckoutRateLimitPort } from '../application/ports/checkout-rate-limit.port';
import { CHECKOUT_ADMISSION_REFUSED_TOTAL } from '../checkout-admission.metric';

const LOG_CONTEXT = 'CheckoutRateLimit';
const LOG_SAMPLE_WINDOW_MS = 10_000;

export const CHECKOUT_RATE_BREAKER = 'checkout_rate_redis';
export const CHECKOUT_RATE_KEY = 'checkout:rate';
/** How far ahead of the rate a burst may run: this many milliseconds' worth of orders at once. */
export const CHECKOUT_RATE_BURST_MS = 3_000;
const REDIS_TIMEOUT_MS = 250;

// A token bucket kept as one number, the time at which it is full again. Redis's clock, since the
// replicas' clocks disagree. A refusal writes nothing, as Redis fsyncs every write.
const RATE_SCRIPT = `
local time = redis.call('TIME')
local now = time[1] * 1000 + time[2] / 1000
local interval, burst = 1000 / ARGV[1], tonumber(ARGV[2])
local most = now + 2 * burst
local full_at = math.max(tonumber(redis.call('GET', KEYS[1]) or 0), now)
-- Far beyond what spending can reach: the clock was set back. A step of up to a burst only waits it out, even
-- at the cap, as starting afresh would let a whole burst in again.
if full_at > most + burst then full_at = now end
full_at = full_at + interval
if ARGV[3] == '0' then return full_at <= now + burst and 1 or 0 end
-- Past the burst it is a debt, which those who come next wait out.
full_at = math.min(full_at, most)
redis.call('SET', KEYS[1], string.format('%.3f', full_at), 'PX', math.ceil(full_at - now))
return 1
`;

type RateClient = Redis & {
  checkoutRate(key: string, perSec: number, burstMs: number, spend: 0 | 1): Promise<0 | 1>;
};

/**
 * Admits `CHECKOUT_ADMIT_PER_SEC` new orders a second over all replicas; 0 turns it off. What an order
 * costs comes after its checkout was answered, so a limit on waiting checkouts cannot see it. Without
 * an answer from Redis everything is admitted, and `CHECKOUT_MAX_IN_FLIGHT` is what is left.
 */
@Injectable()
export class RedisCheckoutRateLimit implements CheckoutRateLimitPort {
  private readonly client: RateClient;
  private readonly breaker: OutboundCall;
  private readonly perSec: number;
  private readonly shouldLog = createLogSampler(LOG_SAMPLE_WINDOW_MS);

  constructor(
    redis: RedisService,
    breakers: CircuitBreakerFactory,
    config: ConfigService,
    @InjectMetric(CHECKOUT_ADMISSION_REFUSED_TOTAL) private readonly refused: Counter<string>,
    private readonly logger: PinoLogger,
  ) {
    this.client = redis.getClient() as RateClient;
    this.client.defineCommand('checkoutRate', { lua: RATE_SCRIPT, numberOfKeys: 1 });
    this.breaker = breakers.create(CHECKOUT_RATE_BREAKER, { timeoutMs: REDIS_TIMEOUT_MS, traced: false });
    this.perSec = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga').admitPerSec;
    logger.setContext(LOG_CONTEXT);
  }

  hasRoom(): Promise<boolean> {
    return this.ask(0);
  }

  async spend(): Promise<void> {
    await this.ask(1);
  }

  recordRefusal(): void {
    this.refused.inc({ limit: 'rate' });
    if (this.shouldLog('refused')) this.logger.warn({ perSec: this.perSec }, 'refusing checkouts over the rate');
  }

  private async ask(spend: 0 | 1): Promise<boolean> {
    if (this.perSec === 0) return true;
    try {
      return await this.breaker.run(
        async () =>
          (await this.client.checkoutRate(CHECKOUT_RATE_KEY, this.perSec, CHECKOUT_RATE_BURST_MS, spend)) === 1,
      );
    } catch {
      // The breaker logs and meters the outage; a line here would be one per checkout.
      return true;
    }
  }
}

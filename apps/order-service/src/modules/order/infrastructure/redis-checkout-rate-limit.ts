import { setTimeout as sleep } from 'node:timers/promises';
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
import type { CheckoutRateLimitPort, CheckoutRefusal } from '../application/ports/checkout-rate-limit.port';
import { CHECKOUT_ADMISSION_REFUSED_TOTAL } from '../checkout-admission.metric';

const LOG_CONTEXT = 'CheckoutRateLimit';
const LOG_SAMPLE_WINDOW_MS = 10_000;

export const CHECKOUT_RATE_BREAKER = 'checkout_rate_redis';
export const CHECKOUT_RATE_KEY = 'checkout:rate';
/** How far ahead of the rate a burst may run: this many milliseconds' worth of orders at once. */
export const CHECKOUT_RATE_BURST_MS = 3_000;
const REDIS_TIMEOUT_MS = 250;

// A token bucket kept as one number, the time at which it is full again. Redis's clock, since the
// replicas' clocks disagree. Answers the milliseconds until there is room, 0 when there is some now. Only
// a turn taken is written, as Redis fsyncs every write.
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
local wait = math.max(0, math.ceil(full_at - now - burst))
if ARGV[3] == 'look' or (ARGV[3] == 'take' and wait > 0) then return wait end
-- Past the burst it is a debt, which those who come next wait out.
full_at = math.min(full_at, most)
redis.call('SET', KEYS[1], string.format('%.3f', full_at), 'PX', math.ceil(full_at - now))
return wait
`;

/** `take` needs room; `spend` goes into debt without it. */
type RateOp = 'look' | 'take' | 'spend';

type RateClient = Redis & {
  checkoutRate(key: string, perSec: number, burstMs: number, op: RateOp): Promise<number>;
};

/**
 * Admits `CHECKOUT_ADMIT_PER_SEC` new orders a second over all replicas; 0 turns it off. What an order
 * costs comes after its checkout was answered, so a limit on waiting checkouts cannot see it. Without
 * an answer from Redis every buyer who waits for an answer is admitted, and `CHECKOUT_MAX_IN_FLIGHT` is
 * what is left; queued checkouts keep to the rate, each process by itself.
 */
@Injectable()
export class RedisCheckoutRateLimit implements CheckoutRateLimitPort {
  private readonly client: RateClient;
  private readonly breaker: OutboundCall;
  private readonly perSec: number;
  private readonly shouldLog = createLogSampler(LOG_SAMPLE_WINDOW_MS);
  // One asks Redis at a time and the others line up behind it, so turns go out in order.
  private lastInLine: Promise<unknown> = Promise.resolve();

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

  async hasRoom(): Promise<boolean> {
    return !(await this.ask('look'));
  }

  async spend(): Promise<void> {
    await this.ask('spend');
  }

  takeTurn(waitMs: number): Promise<boolean> {
    const until = Date.now() + waitMs;
    const turn = this.lastInLine.then(() => this.waitForTurn(until));
    this.lastInLine = turn;
    return turn;
  }

  recordRefusal(by: CheckoutRefusal): void {
    this.refused.inc({ limit: by });
    if (this.shouldLog(by)) this.logger.warn({ perSec: this.perSec, limit: by }, 'refusing checkouts over the rate');
  }

  private async waitForTurn(until: number): Promise<boolean> {
    while (Date.now() < until) {
      const waitMs = await this.ask('take');
      if (waitMs === 0) return true;
      if (waitMs === null) {
        await sleep(1_000 / this.perSec);
        return true;
      }
      if (Date.now() + waitMs >= until) return false;
      await sleep(waitMs);
    }
    return false;
  }

  /** Milliseconds until there is room; null when Redis did not answer. */
  private async ask(op: RateOp): Promise<number | null> {
    if (this.perSec === 0) return 0;
    try {
      return await this.breaker.run(() =>
        this.client.checkoutRate(CHECKOUT_RATE_KEY, this.perSec, CHECKOUT_RATE_BURST_MS, op),
      );
    } catch {
      // The breaker logs and meters the outage; a line here would be one per checkout.
      return null;
    }
  }
}

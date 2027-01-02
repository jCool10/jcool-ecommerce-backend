import { describe, expect, it } from 'vitest';
import { CHECKOUT_STATUS_THROTTLE, DEFAULT_THROTTLER } from '@jcool/platform/throttler';
import { CHECKOUT_INTAKE_DEFAULTS } from './checkout-intake.config';
import { assertCheckoutIntakeEnv } from './checkout-intake.env';

const ON = { CHECKOUT_INTAKE_ENABLED: 'true', CHECKOUT_ADMIT_PER_SEC: 8, DB_POOL_MAX: 40 };

describe('checkout intake env', () => {
  it('asks nothing of a deployment that leaves the queue off', () => {
    expect(() => assertCheckoutIntakeEnv({ DB_POOL_MAX: 30, CHECKOUT_ADMIT_PER_SEC: 0 })).not.toThrow();
  });

  it('needs a checkout rate to work the queue off at', () => {
    expect(() => assertCheckoutIntakeEnv(ON)).not.toThrow();
    expect(() => assertCheckoutIntakeEnv({ ...ON, CHECKOUT_ADMIT_PER_SEC: 0 })).toThrow(/CHECKOUT_ADMIT_PER_SEC/);
  });

  it('keeps five pool connections spare beyond both queue workers and both saga pools', () => {
    expect(() => assertCheckoutIntakeEnv({ ...ON, DB_POOL_MAX: 39 })).toThrow(
      /QUEUE_WORKER_CONCURRENCY \(5\) \+ CHECKOUT_INTAKE_CONCURRENCY \(10\) \+ .* \+ 5 must not exceed DB_POOL_MAX \(39\)/,
    );
  });

  it('takes no more workers than can get a turn before they give up', () => {
    expect(() => assertCheckoutIntakeEnv({ ...ON, CHECKOUT_ADMIT_PER_SEC: 2 })).toThrow(
      /CHECKOUT_INTAKE_CONCURRENCY \(10\) must not exceed CHECKOUT_ADMIT_PER_SEC \(2\) × 4/,
    );
  });

  it('lets every checkout one network may have queued be followed from that network', () => {
    const { limit, ttl } = CHECKOUT_STATUS_THROTTLE[DEFAULT_THROTTLER];
    const pollsPerCheckout = limit / CHECKOUT_INTAKE_DEFAULTS.CHECKOUT_INTAKE_MAX_PER_NETWORK;

    expect(ttl / pollsPerCheckout).toBeLessThanOrEqual(3_000);
  });
});

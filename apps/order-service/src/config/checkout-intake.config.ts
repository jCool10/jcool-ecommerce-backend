import { parseIntOr } from '@jcool/platform/config';

// Keyed by env var so env validation resolves an unset var to the same value this config loads.
export const CHECKOUT_INTAKE_DEFAULTS = {
  CHECKOUT_INTAKE_MAX_WAIT_SEC: 60,
  CHECKOUT_INTAKE_MAX_IN_FLIGHT: 8,
  CHECKOUT_INTAKE_MAX_PER_NETWORK: 24,
  CHECKOUT_INTAKE_CONCURRENCY: 10,
  CHECKOUT_INTAKE_RECOVERY_INTERVAL_MS: 5_000,
} as const;

/** How long a worker waits for a turn of the checkout rate before it lets the queue retry. */
export const INTAKE_TURN_WAIT_SEC = 4;

const int = (key: keyof typeof CHECKOUT_INTAKE_DEFAULTS): number =>
  parseIntOr(process.env[key], CHECKOUT_INTAKE_DEFAULTS[key]);

export const checkoutIntakeConfig = () => ({
  checkoutIntake: {
    // Whether `Prefer: respond-async` is honoured. Off, what was queued is still worked off and answered.
    enabled: process.env.CHECKOUT_INTAKE_ENABLED === 'true',
    // The queue holds CHECKOUT_ADMIT_PER_SEC times this, so the last one in waits about this long.
    maxWaitSec: int('CHECKOUT_INTAKE_MAX_WAIT_SEC'),
    // Requests being accepted at once, per process. Apart from CHECKOUT_MAX_IN_FLIGHT, whose slots are held
    // for seconds when the sagas are behind, which is when the queue is needed. Accepting is bound by CPU,
    // so more slots make everyone wait longer and get nobody in sooner.
    maxInFlight: int('CHECKOUT_INTAKE_MAX_IN_FLIGHT'),
    // Checkouts of one client network open at once; 0 turns the limit off.
    maxPerNetwork: int('CHECKOUT_INTAKE_MAX_PER_NETWORK'),
    // Queued checkouts a process works on at once. Each waits for its Try, so this over the time a Try takes
    // bounds the pace.
    concurrency: int('CHECKOUT_INTAKE_CONCURRENCY'),
    recovery: {
      enabled: process.env.CHECKOUT_INTAKE_RECOVERY_ENABLED !== 'false',
      intervalMs: int('CHECKOUT_INTAKE_RECOVERY_INTERVAL_MS'),
    },
  },
});

export type CheckoutIntakeConfig = ReturnType<typeof checkoutIntakeConfig>['checkoutIntake'];

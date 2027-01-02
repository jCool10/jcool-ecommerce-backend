import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { IsStrictBoolean, StrictInt, type EnvBase } from '@jcool/platform/config';
import { CHECKOUT_INTAKE_DEFAULTS, INTAKE_TURN_WAIT_SEC } from './checkout-intake.config';
import { CHECKOUT_SAGA_DEFAULTS } from './checkout-saga.config';
import { CROSS_RULE_FOREIGN_DEFAULTS, POOL_SPARE } from './checkout-saga.env';

export function CheckoutIntakeEnv<TBase extends EnvBase>(Base: TBase) {
  class CheckoutIntakeEnv extends Base {
    @IsOptional()
    @IsStrictBoolean()
    CHECKOUT_INTAKE_ENABLED?: string;

    // The stock gate keeps no place longer than 120s, and the order needs 30 of them after its wait.
    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    @Max(90)
    CHECKOUT_INTAKE_MAX_WAIT_SEC?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    CHECKOUT_INTAKE_MAX_IN_FLIGHT?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    CHECKOUT_INTAKE_MAX_PER_NETWORK?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    @Max(50)
    CHECKOUT_INTAKE_CONCURRENCY?: number;

    @IsOptional()
    @IsStrictBoolean()
    CHECKOUT_INTAKE_RECOVERY_ENABLED?: string;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1000)
    CHECKOUT_INTAKE_RECOVERY_INTERVAL_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    RETENTION_CHECKOUT_INTAKE_DAYS?: number;
  }
  return CheckoutIntakeEnv;
}

const DEFAULTS = { ...CHECKOUT_SAGA_DEFAULTS, ...CHECKOUT_INTAKE_DEFAULTS, ...CROSS_RULE_FOREIGN_DEFAULTS };
type NumericKey = keyof typeof DEFAULTS;

/** Only with the queue on: a deployment that leaves it off keeps the settings it has. */
export function assertCheckoutIntakeEnv(
  env: Partial<Record<NumericKey, number>> & { CHECKOUT_INTAKE_ENABLED?: string },
): void {
  if (env.CHECKOUT_INTAKE_ENABLED !== 'true') return;
  const v = (key: NumericKey): number => env[key] ?? DEFAULTS[key];
  const shown = (key: NumericKey) => `${key} (${v(key)})`;
  const violations: string[] = [];

  if (v('CHECKOUT_ADMIT_PER_SEC') === 0) {
    violations.push(
      'CHECKOUT_INTAKE_ENABLED needs CHECKOUT_ADMIT_PER_SEC above 0: the queue is worked off at that rate',
    );
  } else if (v('CHECKOUT_INTAKE_CONCURRENCY') > v('CHECKOUT_ADMIT_PER_SEC') * INTAKE_TURN_WAIT_SEC) {
    violations.push(
      `${shown('CHECKOUT_INTAKE_CONCURRENCY')} must not exceed ${shown('CHECKOUT_ADMIT_PER_SEC')} × ${INTAKE_TURN_WAIT_SEC}: the last in line would give up before its turn`,
    );
  }

  const workers = [
    'QUEUE_WORKER_CONCURRENCY',
    'CHECKOUT_INTAKE_CONCURRENCY',
    'SAGA_ACTIVITY_CONCURRENCY',
    'SAGA_LOCAL_ACTIVITY_CONCURRENCY',
  ] as const;
  const needed = workers.reduce((sum, key) => sum + v(key), POOL_SPARE);
  if (needed > v('DB_POOL_MAX')) {
    violations.push(`${workers.map(shown).join(' + ')} + ${POOL_SPARE} must not exceed ${shown('DB_POOL_MAX')}`);
  }

  if (violations.length > 0) throw new Error(`Environment validation failed -> ${violations.join('; ')}`);
}

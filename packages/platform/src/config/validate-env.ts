import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

// TS2545: a mixin base has to accept `any[]`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EnvBase = new (...args: any[]) => object;

export class EmptyEnv {}

const EXAMPLE_SECRET_PREFIX = 'dev-only';

export function validateEnv<T extends object>(schema: new () => T, config: Record<string, unknown>): T {
  const validated = plainToInstance(schema, config, {
    enableImplicitConversion: false,
  });

  const errors = validateSync(validated, { skipMissingProperties: false });

  if (errors.length > 0) {
    const details = errors
      .map((error) => {
        const constraints = Object.values(error.constraints ?? {}).join(', ');
        return `${error.property}: ${constraints}`;
      })
      .join('; ');
    throw new Error(`Environment validation failed -> ${details}`);
  }

  refuseExampleSecrets(config);
  return validated;
}

/** The .env.example secrets are public, so whoever reads the repository could sign or call with them. */
function refuseExampleSecrets(config: Record<string, unknown>): void {
  if (config.NODE_ENV !== 'production') return;
  const names = Object.keys(config).filter((name) => String(config[name]).startsWith(EXAMPLE_SECRET_PREFIX));
  if (names.length > 0) {
    throw new Error(
      `Environment validation failed -> ${names.join(', ')}: the .env.example placeholder is not allowed in production`,
    );
  }
}

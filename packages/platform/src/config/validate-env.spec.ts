import { describe, expect, it } from 'vitest';
import { AppEnv } from './app.config';
import { EmptyEnv, validateEnv } from './validate-env';

const EXAMPLE = {
  CSRF_SECRET: 'dev-only-change-me-please-use-openssl-rand-base64-48',
  INTERNAL_API_TOKEN: 'dev-only-internal-token-change-me-openssl-rand-hex-32',
  LOG_LEVEL: 'info',
};
const Env = AppEnv(EmptyEnv);
const boot = (env: Record<string, unknown>) => () => validateEnv(Env, env);

describe('validateEnv', () => {
  it('refuses the .env.example secrets in production, naming each and printing none', () => {
    expect(boot({ NODE_ENV: 'production', ...EXAMPLE })).toThrow(
      'Environment validation failed -> CSRF_SECRET, INTERNAL_API_TOKEN: the .env.example placeholder is not allowed in production',
    );
  });

  it('accepts them anywhere else, and real secrets in production', () => {
    expect(boot({ NODE_ENV: 'development', ...EXAMPLE })).not.toThrow();
    expect(boot({ NODE_ENV: 'test', ...EXAMPLE })).not.toThrow();
    expect(boot({ NODE_ENV: 'production', CSRF_SECRET: 'c'.repeat(48) })).not.toThrow();
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppEnv, appConfig } from './app.config';
import { EmptyEnv, validateEnv } from './validate-env';

const Env = AppEnv(EmptyEnv);
const validate = (extra: Record<string, unknown>) => validateEnv(Env, { NODE_ENV: 'test', ...extra });

describe('AppEnv', () => {
  // The loader compares COOKIE_SECURE to the literal 'true'; '1' must not validate and then load as
  // false, or a production auth cookie loses Secure.
  it('refuses a COOKIE_SECURE that is not the literal true or false', () => {
    expect(() => validate({ COOKIE_SECURE: '1' })).toThrow(/COOKIE_SECURE/);
  });

  it.each(['true', 'false'])('accepts COOKIE_SECURE=%s', (value) => {
    expect(validate({ COOKIE_SECURE: value }).COOKIE_SECURE).toBe(value);
  });

  it('accepts COOKIE_SECURE unset', () => {
    expect(validate({}).COOKIE_SECURE).toBeUndefined();
  });
});

describe('appConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Mailed links open an /auth page, which only the gateway routes to the user-service.
  it('points mailed links at the gateway unless APP_PUBLIC_URL says otherwise', () => {
    vi.stubEnv('APP_PUBLIC_URL', undefined);
    expect(appConfig().app.publicUrl).toBe('http://localhost:8080');

    vi.stubEnv('APP_PUBLIC_URL', 'https://shop.test');
    expect(appConfig().app.publicUrl).toBe('https://shop.test');
  });
});

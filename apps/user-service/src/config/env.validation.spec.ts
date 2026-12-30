import 'reflect-metadata';
import { validate } from './env.validation';

const BASE = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/users',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ES256_PRIVATE_KEYS: 'k1:pem',
  JWT_ES256_ACTIVE_KID: 'k1',
  JWT_ISSUER: 'https://users.test.invalid',
  JWT_AUDIENCE: 'jcool',
  CSRF_SECRET: 'c'.repeat(32),
  ID_SERVICE_URL: 'http://gateway:4000',
  INTERNAL_API_TOKEN: 't'.repeat(32),
};

/** The validation message, or null when the environment is accepted. */
function refusal(env: Record<string, unknown>): string | null {
  try {
    validate(env);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

describe('validate', () => {
  it('accepts the minimal set and names each required variable that is missing', () => {
    const required = ['CSRF_SECRET', 'INTERNAL_API_TOKEN', 'ID_SERVICE_URL', 'JWT_ISSUER', 'JWT_AUDIENCE'];

    expect(refusal(BASE)).toBeNull();
    expect(required.filter((name) => refusal({ ...BASE, [name]: undefined })?.includes(name))).toEqual(required);
  });

  // configuration.ts compares against the literal 'true', so '0' or '1' would be silently misread.
  it("accepts only 'true' or 'false' for the boolean switches", () => {
    const flags = ['AUTH_REQUIRE_VERIFIED_EMAIL', 'IDENTITY_PIN_BOOTSTRAP', 'SESSION_EPOCH_RECONCILE_ENABLED'];

    expect(flags.filter((name) => refusal({ ...BASE, [name]: '0' })?.includes(name))).toEqual(flags);
    expect(flags.map((name) => refusal({ ...BASE, [name]: 'false' }))).toEqual([null, null, null]);
  });

  // `parseIntOr` (configuration.ts) reads with `parseInt`, which stops at the first non-digit: '6e4'
  // would load as 2ms, not 2000ms — the value must never validate as an int and then load as this.
  it('refuses a scientific-notation timeout', () => {
    expect(refusal({ ...BASE, ID_SERVICE_TIMEOUT_MS: '6e4' })).toContain('ID_SERVICE_TIMEOUT_MS');
    expect(refusal({ ...BASE, ID_SERVICE_TIMEOUT_MS: '2000' })).toBeNull();
  });

  // durationToMs throws on a bare number rather than guess its unit; boot must fail first, by name.
  it('refuses a duration without a unit, naming the variable', () => {
    const durations = [
      'JWT_ACCESS_TTL',
      'REFRESH_TOKEN_TTL',
      'EMAIL_VERIFICATION_TTL',
      'PASSWORD_RESET_TTL',
      'REFRESH_REUSE_GRACE',
    ];

    expect(durations.filter((name) => refusal({ ...BASE, [name]: '300' })?.includes(name))).toEqual(durations);
    expect(durations.map((name) => refusal({ ...BASE, [name]: '300s' }))).toEqual(durations.map(() => null));
    expect(refusal({ ...BASE, JWT_ACCESS_TTL: '300' })).toContain('unit');
  });

  it('refuses a zero token lifetime but lets the reuse grace window be switched off', () => {
    expect(refusal({ ...BASE, JWT_ACCESS_TTL: '0s' })).toContain('JWT_ACCESS_TTL');
    expect(refusal({ ...BASE, REFRESH_REUSE_GRACE: '0s' })).toBeNull();
  });

  it('requires an http(s) ID_SERVICE_URL but no public TLD', () => {
    const urls = [
      'gateway:4000',
      'ftp://gateway:4000',
      'http://127.0.0.1:4000',
      'http://gateway.railway.internal:4000',
    ];

    const answers = urls.map(
      (url) => refusal({ ...BASE, ID_SERVICE_URL: url })?.includes('ID_SERVICE_URL') ?? 'accepted',
    );

    expect(answers).toEqual([true, true, 'accepted', 'accepted']);
  });

  // A caller's token is set before that caller first deploys, so its absence must still boot.
  it('takes the inventory-service and order-service caller tokens as optional, but never short', () => {
    const names = [
      'INTERNAL_CALLER_TOKEN_INVENTORY_SERVICE',
      'INTERNAL_CALLER_TOKEN_INVENTORY_SERVICE_PREVIOUS',
      'INTERNAL_CALLER_TOKEN_ORDER_SERVICE',
      'INTERNAL_CALLER_TOKEN_ORDER_SERVICE_PREVIOUS',
    ];

    expect(names.map((name) => refusal({ ...BASE, [name]: 'i'.repeat(32) }))).toEqual(names.map(() => null));
    expect(names.filter((name) => refusal({ ...BASE, [name]: 'i'.repeat(31) })?.includes(name))).toEqual(names);
  });

  it('keeps a libuv thread free of hashing', () => {
    const hashing = (concurrent: string, threads?: string) =>
      refusal({ ...BASE, ARGON2_MAX_CONCURRENT: concurrent, ...(threads && { UV_THREADPOOL_SIZE: threads }) });

    expect([hashing('3'), hashing('4', '8'), hashing('1', '2')]).toEqual([null, null, null]);
    expect(hashing('4')).toContain('ARGON2_MAX_CONCURRENT');
    expect(hashing('8', '8')).toContain('ARGON2_MAX_CONCURRENT');
    expect(refusal({ ...BASE, UV_THREADPOOL_SIZE: '1' })).toContain('ARGON2_MAX_CONCURRENT');
  });

  it('requires TRUST_PROXY and APP_PUBLIC_URL in production', () => {
    expect(refusal({ ...BASE, NODE_ENV: 'production' })).toContain('TRUST_PROXY, APP_PUBLIC_URL');
    expect(
      refusal({ ...BASE, NODE_ENV: 'production', TRUST_PROXY: 'fd12::/16', APP_PUBLIC_URL: 'https://shop.test' }),
    ).toBeNull();
  });
});

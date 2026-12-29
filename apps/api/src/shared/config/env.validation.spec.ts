import 'reflect-metadata'; // class-validator decorators; the app gets it from @nestjs/core's bootstrap.
import { describe, expect, it } from 'vitest';
import { NodeEnv } from '@jcool/platform/config';
import { validate } from './env.validation';

// The minimum a boot needs to get past every other required var, so each case below isolates one.
const BASE_ENV = {
  NODE_ENV: NodeEnv.Test,
  DATABASE_URL: 'postgresql://user:pw@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  AUTH_JWKS_URL: 'http://user-service.railway.internal:3000/.well-known/jwks.json',
  JWT_ISSUER: 'https://api.jcool.test',
  JWT_AUDIENCE: 'jcool',
  USER_SERVICE_INTERNAL_URL: 'http://user-service.railway.internal:3000',
  INTERNAL_API_TOKEN: 'internal-api-token-not-a-real-secret-0000',
  ID_SERVICE_URL: 'http://gateway.railway.internal:4000',
  INVENTORY_SERVICE_URL: 'http://inventory-service.railway.internal:3000',
  INVENTORY_SERVICE_TOKEN: 'inventory-service-token-not-a-real-secret',
};

describe('env validation', () => {
  it('refuses to boot in production until TRUST_PROXY is set to anything', () => {
    const production = { ...BASE_ENV, NODE_ENV: NodeEnv.Production };

    expect(() => validate(production)).toThrow(/TRUST_PROXY/);
    for (const value of ['fd12::/16', '1', 'false']) {
      expect(() => validate({ ...production, TRUST_PROXY: value }), value).not.toThrow();
    }
  });

  it('leaves TRUST_PROXY optional outside production', () => {
    expect(() => validate(BASE_ENV)).not.toThrow();
  });

  it('requires SEARCH_URL in production only when search is on', () => {
    const production = { ...BASE_ENV, NODE_ENV: NodeEnv.Production, TRUST_PROXY: 'false' };

    expect(() => validate(production)).not.toThrow();
    expect(() => validate({ ...production, SEARCH_ENABLED: 'true' })).toThrow(/SEARCH_URL/);
    expect(() => validate({ ...production, SEARCH_ENABLED: 'true', SEARCH_URL: 'http://es:9200' })).not.toThrow();
    expect(() => validate({ ...BASE_ENV, SEARCH_ENABLED: 'true' })).not.toThrow();
  });

  // Stripe lives in the payment-service now, along with its boot guard.
  it('boots in production with no Stripe setting at all', () => {
    const production = { ...BASE_ENV, NODE_ENV: NodeEnv.Production, TRUST_PROXY: 'false' };

    expect(() => validate(production)).not.toThrow();
  });

  // The order-service owns checkout now; a deployment still carrying the old names must boot.
  it('boots in production without Temporal or the payment-service', () => {
    const production = { ...BASE_ENV, NODE_ENV: NodeEnv.Production, TRUST_PROXY: 'false' };

    expect(() => validate(production)).not.toThrow();
    expect(() =>
      validate({ ...production, PAYMENT_SERVICE_URL: 'not-a-url', PAYMENT_COMMAND_TIMEOUT_MS: 'x' }),
    ).not.toThrow();
  });

  it('refuses to boot without a usable link to the inventory-service', () => {
    const refused: [string, string | undefined][] = [
      ['INVENTORY_SERVICE_URL', undefined],
      ['INVENTORY_SERVICE_URL', 'inventory-service:3000'],
      ['INVENTORY_SERVICE_TOKEN', undefined],
      ['INVENTORY_SERVICE_TOKEN', 'a'.repeat(31)],
      ['INVENTORY_SERVICE_TIMEOUT_MS', '99'],
    ];
    for (const [key, value] of refused) {
      expect(() => validate({ ...BASE_ENV, [key]: value }), `${key}=${value}`).toThrow(new RegExp(key));
    }
  });

  // Each api-events job holds a connection for its transaction; HTTP keeps five no worker can take.
  it('keeps five pool connections spare beyond the queue worker', () => {
    expect(() => validate({ ...BASE_ENV, QUEUE_WORKER_CONCURRENCY: '5' })).not.toThrow();
    expect(() => validate({ ...BASE_ENV, QUEUE_WORKER_CONCURRENCY: '6' })).toThrow(
      /QUEUE_WORKER_CONCURRENCY \(6\) \+ 5 must not exceed DB_POOL_MAX \(10\)/,
    );
    expect(() => validate({ ...BASE_ENV, QUEUE_WORKER_CONCURRENCY: '6', DB_POOL_MAX: '11' })).not.toThrow();
  });

  // Without any one of these the api boots and then refuses every caller.
  it('refuses to boot without a setting the user-service link needs', () => {
    const required = ['AUTH_JWKS_URL', 'JWT_ISSUER', 'JWT_AUDIENCE', 'USER_SERVICE_INTERNAL_URL', 'INTERNAL_API_TOKEN'];
    for (const key of required) {
      const without: Record<string, unknown> = { ...BASE_ENV };
      delete without[key];

      expect(() => validate(without), key).toThrow(new RegExp(key));
    }
  });

  it('refuses to boot without an http id-service address', () => {
    const { ID_SERVICE_URL: _, ...without } = BASE_ENV;

    expect(() => validate(without)).toThrow(/ID_SERVICE_URL/);
    expect(() => validate({ ...BASE_ENV, ID_SERVICE_URL: 'gateway:4000' })).toThrow(/ID_SERVICE_URL/);
  });

  it('bounds the id-service timeout', () => {
    expect(() => validate({ ...BASE_ENV, ID_SERVICE_TIMEOUT_MS: '99' })).toThrow(/ID_SERVICE_TIMEOUT_MS/);
    expect(() => validate({ ...BASE_ENV, ID_SERVICE_TIMEOUT_MS: '2e3' })).toThrow(/ID_SERVICE_TIMEOUT_MS/);
    expect(() => validate({ ...BASE_ENV, ID_SERVICE_TIMEOUT_MS: '2000' })).not.toThrow();
  });

  it('refuses a short internal token', () => {
    expect(() => validate({ ...BASE_ENV, INTERNAL_API_TOKEN: 'a'.repeat(31) })).toThrow(/INTERNAL_API_TOKEN/);
  });

  it('refuses a user-service or JWKS address that is not an http URL', () => {
    expect(() => validate({ ...BASE_ENV, USER_SERVICE_INTERNAL_URL: 'user-service:3000' })).toThrow(
      /USER_SERVICE_INTERNAL_URL/,
    );
    expect(() => validate({ ...BASE_ENV, AUTH_JWKS_URL: 'jwks.json' })).toThrow(/AUTH_JWKS_URL/);
  });

  it('caps the order.paid retry budget', () => {
    expect(() => validate({ ...BASE_ENV, ORDER_PAID_CONSUMER_ATTEMPTS: '31' })).toThrow(/ORDER_PAID_CONSUMER_ATTEMPTS/);
    expect(() => validate({ ...BASE_ENV, ORDER_PAID_CONSUMER_ATTEMPTS: '15' })).not.toThrow();
  });

  it('accepts the order-service caller token only at full length', () => {
    for (const key of ['INTERNAL_CALLER_TOKEN_ORDER_SERVICE', 'INTERNAL_CALLER_TOKEN_ORDER_SERVICE_PREVIOUS']) {
      expect(() => validate({ ...BASE_ENV, [key]: 'a'.repeat(31) }), key).toThrow(new RegExp(key));
      expect(() => validate({ ...BASE_ENV, [key]: 'a'.repeat(32) }), key).not.toThrow();
    }
  });

  // The platform injects its own variables, and a retired key can linger in a deployment.
  it('boots with env keys the schema does not declare', () => {
    expect(() => validate({ ...BASE_ENV, RAILWAY_DEPLOYMENT_DRAINING_SECONDS: 'not-a-number' })).not.toThrow();
  });

  // `parseIntOr` in configuration.ts reads with `parseInt`, which stops at the first non-digit:
  // '6e4' would load as 6ms, not 60000ms. Validation must refuse the value a loader would misread
  // rather than accept it and drift.
  it('refuses scientific-notation and hex integers that a loader would parse differently', () => {
    expect(() => validate({ ...BASE_ENV, OUTBOX_POLL_MS: '1e3' })).toThrow(/OUTBOX_POLL_MS/);
    expect(() => validate({ ...BASE_ENV, QUEUE_CONSUMER_BACKOFF_MS: '1e3' })).toThrow(/QUEUE_CONSUMER_BACKOFF_MS/);
    expect(() => validate({ ...BASE_ENV, OUTBOX_POLL_MS: '1000' })).not.toThrow();
  });

  // configuration.ts reads these with `!== 'false'` or `=== 'true'`, so '0'/'1' must be refused
  // instead of silently loading as the opposite of what they validated as.
  it("refuses '0'/'1' for boolean switches instead of loading the opposite of what was set", () => {
    expect(() => validate({ ...BASE_ENV, OUTBOX_RELAY_ENABLED: '0' })).toThrow(/OUTBOX_RELAY_ENABLED/);
    expect(() => validate({ ...BASE_ENV, SEARCH_ENABLED: '1' })).toThrow(/SEARCH_ENABLED/);
    expect(() => validate({ ...BASE_ENV, OUTBOX_RELAY_ENABLED: 'false', SEARCH_ENABLED: 'true' })).not.toThrow();
  });

  // app.config.ts compares COOKIE_SECURE to the literal 'true'; '1' must not validate and then load
  // as false, or a production auth cookie loses Secure.
  it('refuses a non-literal COOKIE_SECURE', () => {
    expect(() => validate({ ...BASE_ENV, COOKIE_SECURE: '1' })).toThrow(/COOKIE_SECURE/);
    expect(() => validate({ ...BASE_ENV, COOKIE_SECURE: 'true' })).not.toThrow();
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseEnv, databaseConfig } from './database.config';
import { EmptyEnv, validateEnv } from './validate-env';

const KEYS = ['DB_POOL_CONNECTION_TIMEOUT_MS', 'DB_QUERY_TIMEOUT_MS', 'DB_STATEMENT_TIMEOUT_MS'] as const;

const Env = DatabaseEnv(EmptyEnv);
const validate = (env: Record<string, string>) => () => validateEnv(Env, { DATABASE_URL: 'postgresql://db', ...env });

describe('databaseConfig', () => {
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  // A blank value read as 0 would give pg a connection timeout of "wait forever".
  it('keeps the default connection timeout when the env is unset or blank', () => {
    const connectionTimeoutFor = (raw: string | undefined): number => {
      if (raw === undefined) delete process.env.DB_POOL_CONNECTION_TIMEOUT_MS;
      else process.env.DB_POOL_CONNECTION_TIMEOUT_MS = raw;
      return databaseConfig().database.connectionTimeoutMs;
    };

    expect([undefined, '', '  '].map(connectionTimeoutFor)).toEqual([5000, 5000, 5000]);
  });

  it('honors an override', () => {
    process.env.DB_QUERY_TIMEOUT_MS = '2000';

    expect(databaseConfig().database.queryTimeoutMs).toBe(2000);
  });

  it('bounds a statement on the server first and on the client later, unless set to 0', () => {
    delete process.env.DB_STATEMENT_TIMEOUT_MS;
    delete process.env.DB_QUERY_TIMEOUT_MS;
    expect(databaseConfig().database).toMatchObject({ statementTimeoutMs: 10_000, queryTimeoutMs: 15_000 });

    process.env.DB_STATEMENT_TIMEOUT_MS = '0';
    process.env.DB_QUERY_TIMEOUT_MS = '0';
    expect(databaseConfig().database).toMatchObject({ statementTimeoutMs: 0, queryTimeoutMs: 0 });
  });
});

describe('DatabaseEnv timeouts', () => {
  it('accepts the defaults, a pair in order, and either one turned off', () => {
    expect(validate({})).not.toThrow();
    expect(validate({ DB_STATEMENT_TIMEOUT_MS: '2000', DB_QUERY_TIMEOUT_MS: '3000' })).not.toThrow();
    expect(validate({ DB_STATEMENT_TIMEOUT_MS: '0', DB_QUERY_TIMEOUT_MS: '3000' })).not.toThrow();
    expect(validate({ DB_STATEMENT_TIMEOUT_MS: '30000', DB_QUERY_TIMEOUT_MS: '0' })).not.toThrow();
  });

  it('refuses a client timeout that would fire before the server cancels, naming both variables', () => {
    const both = /(?=.*DB_STATEMENT_TIMEOUT_MS)(?=.*DB_QUERY_TIMEOUT_MS)/;

    expect(validate({ DB_STATEMENT_TIMEOUT_MS: '3000', DB_QUERY_TIMEOUT_MS: '2000' })).toThrow(both);
    expect(validate({ DB_STATEMENT_TIMEOUT_MS: '3000', DB_QUERY_TIMEOUT_MS: '3000' })).toThrow(both);
  });

  it('checks a lone override against the default of the other', () => {
    expect(validate({ DB_STATEMENT_TIMEOUT_MS: '20000' })).toThrow(/DB_QUERY_TIMEOUT_MS \(15000\)/);
    expect(validate({ DB_QUERY_TIMEOUT_MS: '5000' })).toThrow(/DB_STATEMENT_TIMEOUT_MS \(10000\)/);
  });
});

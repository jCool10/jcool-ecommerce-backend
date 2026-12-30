import { Writable } from 'node:stream';
import { ServiceUnavailableException } from '@nestjs/common';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import type { ClsService } from 'nestjs-cls';
import { type LoggerOptions, pino, stdSerializers } from 'pino';
import { describe, expect, it } from 'vitest';
import { createLoggerParams } from './logger-params';

const EMAIL = 'canary@example.com';
const HASH = '$argon2id$v=19$canary-hash';
const SQL = 'insert into "users" ("email", "password_hash") values ($1, $2)';

const inactiveCls = { isActive: () => false } as unknown as ClsService;

function pgError(message: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { severity: 'ERROR', ...fields });
}

const uniqueViolation = () =>
  pgError('duplicate key value violates unique constraint "users_email_unique"', {
    code: '23505',
    detail: `Key (email)=(${EMAIL}) already exists.`,
    where: `unnamed portal parameter $1 = '${EMAIL}'`,
    table: 'users',
    constraint: 'users_email_unique',
  });

const queryError = (params: unknown[] = [EMAIL, HASH], cause: Error = uniqueViolation()) =>
  new DrizzleQueryError(SQL, params, cause);

/** What reaches the log store, through the options the services boot with. */
function logged(write: (logger: pino.Logger) => void, { inRequest = false } = {}): string {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const options = createLoggerParams(fakeConfigService({ 'app.env': 'production' }), inactiveCls)
    .pinoHttp as LoggerOptions;
  // Inside a request pino-http hands the serializer an error it has already serialized.
  const serializers = { ...options.serializers };
  if (inRequest) serializers.err = stdSerializers.wrapErrorSerializer(serializers.err);
  write(pino({ ...options, serializers }, stream));
  return lines.join('');
}

const errOf = (line: string) => (JSON.parse(line) as { err: Record<string, unknown> }).err;

function expectNoValues(output: string): void {
  expect(output).not.toBe('');
  expect(output).not.toContain('canary');
}

describe.each([
  ['outside a request', { inRequest: false }],
  ['inside a request', { inRequest: true }],
])('a failed query in the log, %s', (_name, mode) => {
  it('keeps the statement, the SQLSTATE and the constraint, and loses every value', () => {
    const output = logged((logger) => logger.error({ err: queryError() }, 'request failed'), mode);

    expectNoValues(output);
    const err = errOf(output);
    expect(err.type).toBe('DrizzleQueryError');
    expect(err.query).toBe(SQL);
    expect(err.code).toBe('23505');
    expect(err.message).toContain('users_email_unique');
    expect(err.stack).toContain('query-values-in-logs.spec');
    expect(err.stack).toContain('caused by: Error: duplicate key value');
  });

  it('keeps the fields of a database error logged on its own', () => {
    const output = logged((logger) => logger.error({ err: uniqueViolation() }, 'request failed'), mode);

    expectNoValues(output);
    expect(errOf(output)).toMatchObject({ code: '23505', table: 'users', constraint: 'users_email_unique' });
  });

  it.each([
    ['a line break', `first\nsecond ${EMAIL}`],
    ['the marker itself', `x\nparams: ${EMAIL}\nparams: ${EMAIL}`],
    ['text shaped like a stack frame', `x\n    at canary (/app/canary.js:1:1)\n    at ${EMAIL}`],
    ['a replacement pattern', `$& $1 ${EMAIL}`],
  ])('is not fooled by a value holding %s', (_case, value) => {
    const output = logged((logger) => logger.error({ err: queryError([value]) }, 'request failed'), mode);

    expectNoValues(output);
    expect(errOf(output).stack).toContain('query-values-in-logs.spec');
  });

  it.each([
    ['a cause several errors down', () => new Error('outer', { cause: new Error('middle', { cause: queryError() }) })],
    ['an HTTP exception', () => new ServiceUnavailableException('Service unavailable', { cause: queryError() })],
    ['an aggregate', () => new AggregateError([queryError(), uniqueViolation()], 'both failed')],
    ['a field of another error', () => Object.assign(new Error('outer'), { attempts: [{ error: queryError() }] })],
  ])('reaches %s', (_case, build) => {
    expectNoValues(logged((logger) => logger.error({ err: build() }, 'request failed'), mode));
  });

  it('ends on a cause that loops', () => {
    const outer = new Error('outer');
    outer.cause = queryError([EMAIL], Object.assign(new Error('inner'), { cause: outer }));

    expectNoValues(logged((logger) => logger.error({ err: outer }, 'request failed'), mode));
  });

  it('drops the value Postgres quotes when it cannot parse one', () => {
    for (const message of [
      `invalid input syntax for type bigint: "${EMAIL}"`,
      `invalid input value for enum role: "${EMAIL}"`,
      `value "${EMAIL}" is out of range for type integer`,
      `date/time field value out of range: "${EMAIL}"`,
    ]) {
      expectNoValues(
        logged((logger) => logger.error({ err: pgError(message, { code: '22P02' }) }, 'request failed'), mode),
      );
    }
  });

  it('does not touch the error the caller still holds', () => {
    const error = queryError();
    logged((logger) => logger.error({ err: error }, 'request failed'), mode);

    expect(error.params).toEqual([EMAIL, HASH]);
    expect(error.message).toContain(EMAIL);
    expect(error.cause).toMatchObject({ code: '23505', detail: expect.stringContaining(EMAIL) as unknown });
  });

  // A timed-out fetch rejects with a DOMException, whose fields only the original instance can read.
  it.each([
    ['on its own', (timeout: Error) => timeout],
    ['as a cause', (timeout: Error) => new Error('inventory-service did not answer', { cause: timeout })],
  ])('writes an error whose fields are private to it, %s', (_case, wrap) => {
    const timeout = new DOMException('aborted due to timeout', 'TimeoutError');

    const err = errOf(logged((logger) => logger.error({ err: wrap(timeout) }, 'degraded'), mode));

    expect(err.message).toContain('aborted due to timeout');
    expect(err.type).toBe(wrap(timeout).constructor.name);
  });

  // The caller logs on its way to a fallback, so a throw here would take the fallback with it.
  it('never throws at the code that logs, whatever the error', () => {
    const hostile = Object.defineProperty(new Error('outer'), 'detail', {
      get: () => {
        throw new Error('unreadable');
      },
    });

    const output = logged((logger) => logger.error({ err: hostile }, 'degraded'), mode);

    expect((JSON.parse(output) as { msg: string }).msg).toBe('degraded');
  });

  it('writes any other error exactly as pino would', () => {
    const plain = Object.assign(new TypeError('boom', { cause: new Error('root') }), {
      code: 'E_PLAIN',
      detail: 'not a database error',
      context: { attempt: 2 },
    });

    expect(errOf(logged((logger) => logger.error({ err: plain }, 'request failed'), mode))).toEqual(
      JSON.parse(JSON.stringify(stdSerializers.err(plain))),
    );
  });
});

describe('a failed query in the message of a log line', () => {
  it.each([
    ['an error logged with no message', (logger: pino.Logger) => logger.error(queryError())],
    ['an err field with no message', (logger: pino.Logger) => logger.error({ err: queryError() })],
    ['a message built from the error', (logger: pino.Logger) => logger.error(`sweep failed: ${queryError().message}`)],
    ['an interpolated argument', (logger: pino.Logger) => logger.error('sweep failed: %s', queryError().message)],
  ])('holds no value for %s', (_case, write) => {
    const output = logged(write);

    expectNoValues(output);
    expect((JSON.parse(output) as { msg: string }).msg).toContain('insert into');
  });
});

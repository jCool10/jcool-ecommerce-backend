import {
  ArgumentsHost,
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { ClockStalledError } from '@jcool/id-generator/errors';
import { DomainError } from '@jcool/kernel';
import type { ClsService } from 'nestjs-cls';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { HttpExceptionFilter } from './http-exception.filter';

vi.mock('@sentry/nestjs', () => ({ captureException: vi.fn() }));

const captureException = vi.mocked(Sentry.captureException);

const cls = { isActive: () => true, getId: () => 'req-1', get: () => undefined } as unknown as ClsService;
const config = fakeConfigService({ 'app.env': 'test' });
const logWarn = vi.fn();
const logError = vi.fn();
const logger = fakePinoLogger({ warn: logWarn, error: logError });
const rejection = (): Record<string, unknown> => logWarn.mock.calls[0][0] as Record<string, unknown>;

// `routePath: null` models an unmatched request: Express leaves `req.route` unset, which is every 404.
function makeHost(method = 'GET', url = '/debug/boom', routePath?: string | null) {
  const response = {
    setHeader: vi.fn(),
    getHeader: vi.fn(() => undefined),
    status: vi.fn(() => response),
    json: vi.fn(),
  };
  const path = url.split('?')[0];
  const request = {
    method,
    url,
    path,
    baseUrl: '',
    headers: {},
    ...(routePath === null ? {} : { route: { path: routePath ?? path } }),
  };
  const host = {
    switchToHttp: () => ({ getResponse: () => response, getRequest: () => request }),
  } as unknown as ArgumentsHost;
  return { host, response };
}

describe('HttpExceptionFilter', () => {
  const filter = new HttpExceptionFilter(logger, cls, config);

  beforeEach(() => {
    captureException.mockClear();
    logWarn.mockClear();
    logError.mockClear();
  });

  describe('server error masking', () => {
    const body = (response: ReturnType<typeof makeHost>['response']) =>
      (response.json.mock.calls as unknown as [Record<string, unknown>][])[0][0];

    it('answers a plain Error with a generic 500 that carries neither its text nor a stack', () => {
      const { host, response } = makeHost();

      filter.catch(new Error('db password=hunter2'), host);

      expect(response.status).toHaveBeenCalledWith(500);
      expect(body(response)).toMatchObject({ statusCode: 500, message: 'Internal server error' });
      expect(Object.keys(body(response)).sort()).toEqual(['message', 'path', 'requestId', 'statusCode', 'timestamp']);
      expect(JSON.stringify(body(response))).not.toContain('hunter2');
    });

    it.each([
      [new InternalServerErrorException('internal detail'), 500, 'Internal server error'],
      [new ServiceUnavailableException('upstream detail'), 503, 'Service unavailable'],
    ])('masks the message of a thrown %s and reports it', (exception, status, message) => {
      const { host, response } = makeHost();

      filter.catch(exception, host);

      expect(body(response)).toMatchObject({ statusCode: status, message });
      expect(captureException).toHaveBeenCalledOnce();
    });

    it.each([['a string'], [undefined], [{ code: 1 }]])(
      'answers a thrown %j with a masked 500 and logs an Error',
      (thrown) => {
        const { host, response } = makeHost();

        filter.catch(thrown, host);

        expect(body(response)).toMatchObject({ statusCode: 500, message: 'Internal server error' });
        expect((logError.mock.calls[0][0] as { err: unknown }).err).toBeInstanceOf(Error);
      },
    );

    // Terminus builds this payload and has already logged it; the masking would erase the per-check detail.
    it('answers a health-check result as is, without logging or reporting it', () => {
      const { host, response } = makeHost('GET', '/health/ready');
      const result = {
        status: 'error',
        info: {},
        error: { database: { status: 'down' } },
        details: { database: { status: 'down' } },
      };

      filter.catch(new ServiceUnavailableException(result), host);

      expect(response.status).toHaveBeenCalledWith(503);
      expect(response.json).toHaveBeenCalledWith(result);
      expect(logError).not.toHaveBeenCalled();
      expect(logWarn).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe('Sentry reporting', () => {
    it('reports a 5xx with requestId, traceId and route tags', () => {
      filter.catch(new Error('boom'), makeHost('GET', '/debug/boom').host);

      expect(captureException).toHaveBeenCalledTimes(1);
      const [reported, hint] = captureException.mock.calls[0];
      expect(reported).toBeInstanceOf(Error);
      // Asserted on the whole hint: `tags` lives on only one arm of Sentry's
      // ExclusiveEventHintOrCaptureContext union, so reading it off the union directly does not compile.
      expect(hint).toMatchObject({ tags: { request_id: 'req-1', trace_id: undefined, route: 'GET /debug/boom' } });
    });

    it('does not report a 4xx or a DomainError', () => {
      filter.catch(new BadRequestException('bad'), makeHost('POST', '/auth/register').host);
      filter.catch(new DomainError('Email is not a valid address'), makeHost('POST', '/auth/register').host);

      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe('status mapping', () => {
    it('tells the client of a 503 when to retry, unless the route already did', () => {
      const plain = makeHost('POST', '/orders');
      filter.catch(new ServiceUnavailableException('id service down'), plain.host);
      expect(plain.response.setHeader).toHaveBeenCalledWith('Retry-After', '2');

      const decided = makeHost('POST', '/orders');
      decided.response.getHeader.mockReturnValue('7' as never);
      filter.catch(new ServiceUnavailableException('engine down'), decided.host);
      expect(decided.response.setHeader).not.toHaveBeenCalledWith('Retry-After', expect.anything());

      const broken = makeHost('POST', '/orders');
      filter.catch(new Error('bug'), broken.host);
      expect(broken.response.setHeader).not.toHaveBeenCalledWith('Retry-After', expect.anything());
    });

    it('answers 503 for a stalled identity clock, not 500', () => {
      const { host, response } = makeHost('POST', '/auth/register');

      filter.catch(new ClockStalledError('deadline'), host);

      expect(response.status).toHaveBeenCalledWith(503);
      expect(response.json).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 503, message: 'Service unavailable' }),
      );
    });

    it('answers 422 for a DomainError and keeps its rule message', () => {
      const { host, response } = makeHost('POST', '/auth/register');

      filter.catch(new DomainError('Email is not a valid address'), host);

      expect(response.status).toHaveBeenCalledWith(422);
      expect(response.json).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 422, message: 'Email is not a valid address' }),
      );
    });

    // The shape `http-errors` gives body-parser's rejections, which Nest passes through unwrapped.
    const bodyParserError = (status: number, message: string, expose = true): Error =>
      Object.assign(new Error(message), { status, statusCode: status, expose, type: 'entity.too.large' });

    it.each([
      [413, 'request entity too large'],
      [415, 'unsupported charset "UTF-7"'],
    ])('answers an exposed body-parser %i as itself, unreported', (status, message) => {
      const { host, response } = makeHost('POST', '/auth/register');

      filter.catch(bodyParserError(status, message), host);

      expect(response.status).toHaveBeenCalledWith(status);
      expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: status, message }));
      expect(captureException).not.toHaveBeenCalled();
    });

    it('keeps 500 for an error whose status is not marked for the client', () => {
      const { host, response } = makeHost('POST', '/auth/register');

      filter.catch(bodyParserError(400, 'internal detail', false), host);
      filter.catch(bodyParserError(503, 'upstream detail'), host);

      expect(response.status).toHaveBeenNthCalledWith(1, 500);
      expect(response.status).toHaveBeenNthCalledWith(2, 500);
      expect(captureException).toHaveBeenCalledTimes(2);
    });
  });

  describe('log fields', () => {
    // Nest mounts every route on the root app with its full path, so a matched request carries the
    // template in `route.path` and an empty `baseUrl`.
    it('logs the route template, not the concrete url', () => {
      const { host, response } = makeHost('GET', '/orders/01H8XYZ?expand=items', '/orders/:orderId');

      filter.catch(new BadRequestException('bad'), host);

      expect(rejection()).toMatchObject({ route: '/orders/:orderId' });
      expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ path: '/orders/01H8XYZ?expand=items' }));
    });

    it('falls back to the query-free path when no route matched', () => {
      const { host } = makeHost('GET', '/nope/whatever?x=1', null);

      filter.catch(new NotFoundException(), host);

      expect(rejection()).toMatchObject({ route: '/nope/whatever' });
    });

    // A DomainError gets no Sentry event, so the warn line is the only place its stack survives.
    it('keeps the stack of a DomainError on the warn line', () => {
      const domainError = new DomainError('Email is not a valid address');

      filter.catch(domainError, makeHost('POST', '/auth/register').host);

      expect(rejection()).toMatchObject({ err: domainError });
    });

    it('logs the cause behind a rejection without sending it to the client', () => {
      const { host, response } = makeHost('GET', '/cart');
      const cause = new Error('"exp" claim timestamp check failed');

      filter.catch(new UnauthorizedException('Unauthorized', { cause }), host);

      expect(rejection()).toMatchObject({ reason: 'Unauthorized', cause: '"exp" claim timestamp check failed' });
      expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401, message: 'Unauthorized' }));
      expect(response.json).toHaveBeenCalledWith(expect.not.objectContaining({ cause: expect.anything() as unknown }));
    });

    // An unmatched GET on a mailed `?token=` link is answered `Cannot GET <url>`, query and all.
    it('drops the query string from a reason that echoes the url', () => {
      const { host } = makeHost('GET', '/auth/verify-email?token=mailed-secret', null);

      filter.catch(new NotFoundException('Cannot GET /auth/verify-email?token=mailed-secret'), host);

      expect(rejection()).toMatchObject({ reason: 'Cannot GET /auth/verify-email' });
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain('mailed-secret');
    });

    // `@nestjs/core` turns body-parser's JSON SyntaxError into exactly this: a BadRequestException
    // whose message is V8's own JSON.parse text, quoting the bytes around the parse fault.
    it('replaces a malformed-JSON reason with a fixed line instead of the quoted body', () => {
      const { host, response } = makeHost('POST', '/auth/login');
      const parseMessage = `Unexpected token 'h', ..."password":hunter2} is not valid JSON`;

      filter.catch(new BadRequestException(parseMessage), host);

      expect(rejection()).toMatchObject({ reason: 'malformed request body' });
      expect(rejection()).not.toHaveProperty('cause');
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain('hunter2');
      // The client still gets the original message — it is only their own body, so it is not a leak.
      expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ message: parseMessage }));
    });

    // Defends the case where a `cause` is attached later: the fixed line must win even without the
    // message pattern, and the raw SyntaxError must not resurface through the `cause` field instead.
    it('also fixes the reason when the cause is a SyntaxError, and drops cause from the log', () => {
      const { host } = makeHost('POST', '/orders');
      const cause = new SyntaxError('"password":hunter2} is not valid JSON');

      filter.catch(new BadRequestException('Bad Request', { cause }), host);

      expect(rejection()).toMatchObject({ reason: 'malformed request body' });
      expect(rejection()).not.toHaveProperty('cause');
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain('hunter2');
    });

    // A BadRequestException unrelated to body parsing keeps its real reason — the fix must not
    // genericize every 400.
    it('keeps the real reason for an ordinary BadRequestException', () => {
      const { host } = makeHost('POST', '/orders/checkout');

      filter.catch(new BadRequestException('Cart is empty'), host);

      expect(rejection()).toMatchObject({ reason: 'Cart is empty' });
    });
  });
});

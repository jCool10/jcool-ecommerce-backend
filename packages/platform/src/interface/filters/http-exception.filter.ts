import { ArgumentsHost, BadRequestException, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/nestjs';
import type { Request, Response } from 'express';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
// The error module, never the barrel: a status mapping must not pull the generator into this
// filter's import graph.
import { ClockStalledError } from '@jcool/id-generator/errors';
import { DomainError, toError } from '@jcool/kernel';
import {
  REQUEST_ID_HEADER,
  formatDevRequestLine,
  getActiveTraceId,
  getCorrelationId,
  getDbQueryCount,
  getRequestDurationMs,
} from '../../observability';
import { JSON_PARSE_ERROR, MALFORMED_BODY_REASON } from '../../observability/logging/json-parse-error';
import { withoutQueryValues } from '../../observability/logging/query-error-scrubber';

// Plain numbers so comparisons don't mix enum/number (no-unsafe-enum-comparison).
const SERVER_ERROR_MIN: number = HttpStatus.INTERNAL_SERVER_ERROR;
const SERVICE_UNAVAILABLE: number = HttpStatus.SERVICE_UNAVAILABLE;
const UNPROCESSABLE_ENTITY: number = HttpStatus.UNPROCESSABLE_ENTITY;

const DEFAULT_RETRY_AFTER_SEC = '2';

const LOG_CONTEXT = 'HttpExceptionFilter';

/** Unified error envelope: <500 keep their payload, >=500 are masked to a generic message with the
 * real error logged. Every response carries the correlation requestId. */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly devPretty: boolean;

  constructor(
    private readonly logger: PinoLogger,
    private readonly cls: ClsService,
    config: ConfigService,
  ) {
    this.devPretty = config.get<string>('app.env') === 'development';
    logger.setContext(LOG_CONTEXT);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status = this.resolveStatus(exception);
    const requestId = getCorrelationId(this.cls);

    // Terminus payload IS the HealthCheckResult — return as-is; Terminus already logged it.
    if (this.isHealthCheckResult(exception)) {
      this.setRequestIdHeader(response, requestId);
      response.status(status).json(exception.getResponse());
      return;
    }

    const method = request.method;
    // The low-cardinality TEMPLATE, matching what the canonical log line and the RED metrics label
    // carry — `request.url` would bucket per id and drop a query string into the log. Nest composes
    // the full path onto the root app, so `route.path` is already the template; it is unset only on
    // an unmatched request, where 404s fall back to the query-free path.
    const route = (request.route as { path?: string } | undefined)?.path ?? request.path;
    const durationMs = getRequestDurationMs(this.cls);
    const dbQueries = getDbQueryCount(this.cls);
    const isServerError = status >= SERVER_ERROR_MIN;
    const err = isServerError ? toError(exception) : undefined;
    // A DomainError gets no Sentry event, but a defensive guard that fires is still a bug: keep its
    // stack on the warn line, because the route alone cannot say which guard deep in the model threw.
    const warnErr = !isServerError && exception instanceof DomainError ? exception : undefined;
    const message = this.resolveMessage(exception, status);
    const rejection = isServerError ? {} : this.rejectionFields(exception, message, request.url);

    if (this.devPretty) {
      const line = formatDevRequestLine({
        method,
        route,
        statusCode: status,
        durationMs,
        contentLength: response.getHeader('content-length'),
        dbQueries,
      });
      // 5xx still carries the stack (as an object) so the pretty console prints it below the line.
      if (isServerError) this.logger.error({ err }, line);
      else if (warnErr) this.logger.warn({ ...rejection, err: warnErr }, line);
      else this.logger.warn(rejection, line);
    } else {
      const logFields = {
        statusCode: status,
        method,
        route,
        durationMs,
        'db.queries': dbQueries,
      };
      if (isServerError) this.logger.error({ ...logFields, err }, 'request failed');
      else this.logger.warn({ ...logFields, ...rejection, ...(warnErr ? { err: warnErr } : {}) }, 'request rejected');
    }

    // Separate from requestId; only present when tracing is on. Added to the envelope only —
    // logs already carry it via the pino mixin.
    const traceId = getActiveTraceId();

    // Server errors only: 4xx are client errors and would be noise. A no-op when SENTRY_DSN is
    // unset. traceId/spanId land natively via the context manager; the tags make them searchable.
    if (isServerError && err) {
      try {
        Sentry.captureException(err, {
          tags: {
            request_id: requestId,
            trace_id: traceId,
            // Same value the log line carries, so the two cannot drift.
            route: `${method} ${route}`,
          },
        });
      } catch {
        // swallow — a telemetry failure must not affect the error response
      }
    }

    this.setRequestIdHeader(response, requestId);
    // A route that knows better has set its own already.
    if (status === SERVICE_UNAVAILABLE && response.getHeader('Retry-After') === undefined) {
      response.setHeader('Retry-After', DEFAULT_RETRY_AFTER_SEC);
    }
    response.status(status).json({
      statusCode: status,
      path: request.url,
      timestamp: new Date().toISOString(),
      requestId,
      ...(traceId ? { traceId } : {}),
      message,
    });
  }

  // `cause` is never sent to the client, so a guard can keep the real reason behind a bare 401.
  private rejectionFields(exception: unknown, message: unknown, url: string): { reason: unknown; cause?: string } {
    const cause = exception instanceof HttpException ? exception.cause : undefined;
    if (isMalformedJsonBody(exception, message, cause)) {
      return { reason: MALFORMED_BODY_REASON };
    }
    const reason = withoutQueryString(message, url);
    return cause === undefined ? { reason } : { reason, cause: withoutQueryValues(toError(cause).message) };
  }

  // Echo the correlation id (defensive — the CLS middleware already sets it on the way in).
  private setRequestIdHeader(response: Response, requestId: string | undefined): void {
    if (requestId !== undefined && response.getHeader(REQUEST_ID_HEADER) === undefined) {
      response.setHeader(REQUEST_ID_HEADER, requestId);
    }
  }

  private resolveStatus(exception: unknown): number {
    if (exception instanceof HttpException) {
      return exception.getStatus();
    }
    // Transient host fault, not a handler bug — the caller may retry. Mapped here so every mint path
    // answers alike.
    if (exception instanceof ClockStalledError) {
      return SERVICE_UNAVAILABLE;
    }
    // A business-rule breach is a client error, not a handler bug — 422, and never Sentry-reported.
    if (exception instanceof DomainError) {
      return UNPROCESSABLE_ENTITY;
    }
    return exposedClientError(exception)?.status ?? SERVER_ERROR_MIN;
  }

  private resolveMessage(exception: unknown, status: number): unknown {
    // Never leak internals: any >= 500 is genericized, but "retry later" is worth saying out loud.
    if (status >= SERVER_ERROR_MIN) {
      return status === SERVICE_UNAVAILABLE ? 'Service unavailable' : 'Internal server error';
    }

    if (exception instanceof HttpException) {
      const payload = exception.getResponse();
      if (typeof payload === 'string') {
        return payload;
      }
      // Nest wraps validation errors as { statusCode, message, error }.
      const nested = (payload as { message?: unknown }).message;
      return nested ?? payload;
    }

    // A DomainError message is echoed verbatim, so it is part of the client contract: authors must
    // never interpolate a secret, an internal identifier, or raw request data into one.
    if (exception instanceof DomainError) {
      return exception.message;
    }

    return exposedClientError(exception)?.message ?? 'Unexpected error';
  }

  // Shape-based (not route/type) so a hand-thrown 5xx with a raw string is still masked.
  private isHealthCheckResult(exception: unknown): exception is HttpException {
    if (!(exception instanceof HttpException)) {
      return false;
    }
    const payload = exception.getResponse();
    return (
      typeof payload === 'object' &&
      payload !== null &&
      'status' in payload &&
      'info' in payload &&
      'error' in payload &&
      'details' in payload
    );
  }
}

// Nest's unmatched-route 404 reads `Cannot GET <originalUrl>`, and mailed links carry `?token=`.
function withoutQueryString(message: unknown, url: string): unknown {
  const queryAt = url.indexOf('?');
  if (queryAt === -1) return message;
  const query = url.slice(queryAt);
  const strip = (value: unknown): unknown => (typeof value === 'string' ? value.replaceAll(query, '') : value);
  return Array.isArray(message) ? message.map(strip) : strip(message);
}

// body-parser's own errors (413 too large, 415 charset/encoding) come from `http-errors`, not Nest:
// `expose` marks a status and message meant for the client.
function exposedClientError(exception: unknown): { status: number; message: string } | undefined {
  if (!(exception instanceof Error)) return undefined;
  const { expose, status } = exception as Error & { expose?: unknown; status?: unknown };
  if (expose !== true || typeof status !== 'number' || status < 400 || status >= SERVER_ERROR_MIN) return undefined;
  return { status, message: exception.message };
}

// Nest rewraps body-parser's SyntaxError as a BadRequestException with only its message, which must
// never reach the log.
function isMalformedJsonBody(exception: unknown, message: unknown, cause: unknown): boolean {
  if (!(exception instanceof BadRequestException)) return false;
  if (cause instanceof SyntaxError) return true;
  return typeof message === 'string' && JSON_PARSE_ERROR.test(message);
}

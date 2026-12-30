import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import type { Request, Response } from 'express';
import type { Counter, Histogram } from 'prom-client';
import { type Observable, tap } from 'rxjs';
import { resolveRouteTemplate } from '../http-route.util';
import { HTTP_REQUESTS_TOTAL, HTTP_REQUEST_DURATION_SECONDS } from './metric-definitions';

// The scrape endpoint is skipped because it would measure itself.
const METRICS_ROUTE = '/metrics';

@Injectable()
export class HttpMetricsInterceptor implements NestInterceptor {
  constructor(
    @InjectMetric(HTTP_REQUEST_DURATION_SECONDS) private readonly duration: Histogram<string>,
    @InjectMetric(HTTP_REQUESTS_TOTAL) private readonly total: Counter<string>,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const route = resolveRouteTemplate(this.reflector, context, request.path);

    if (route === METRICS_ROUTE) {
      return next.handle();
    }

    const start = process.hrtime.bigint();
    const elapsed = (): number => Number(process.hrtime.bigint() - start) / 1e9;
    const record = (seconds: number): void => {
      const labels = { method: request.method, route, status_code: response.statusCode };
      this.duration.observe(labels, seconds);
      this.total.inc(labels);
    };

    return next.handle().pipe(
      tap({
        next: () => record(elapsed()),
        // The exception filters have yet to choose the status, and some routes have filters of their own:
        // the answer itself is the only place that is right for all of them.
        error: () => {
          const seconds = elapsed();
          afterAnswer(response, () => record(seconds));
        },
      }),
    );
  }
}

function afterAnswer(response: Response, callback: () => void): void {
  // Closed already when the client left first: the filters still run, before the next macrotask.
  if (response.closed) setImmediate(callback);
  else response.once('close', callback);
}

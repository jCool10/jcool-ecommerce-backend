import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import {
  type ArgumentsHost,
  Catch,
  Controller,
  Get,
  type INestApplication,
  NotFoundException,
  Param,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Test } from '@nestjs/testing';
import { ClockStalledError } from '@jcool/id-generator/errors';
import { DomainError } from '@jcool/kernel';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { ClsService } from 'nestjs-cls';
import { Counter, Histogram, Registry } from 'prom-client';
import { lastValueFrom, of, throwError, type Observable } from 'rxjs';
import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpExceptionFilter } from '../../interface/filters/http-exception.filter';
import { HttpMetricsInterceptor } from './http-metrics.interceptor';
import { HTTP_REQUESTS_TOTAL, HTTP_REQUEST_DURATION_SECONDS } from './metric-definitions';

@Controller('products')
class ProductsController {
  @Get(':idOrSlug')
  findOne(this: void): void {}
}

@Controller('metrics')
class MetricsController {
  @Get()
  index(this: void): void {}
}

class BusyError extends Error {}

function interceptorFor(registry: Registry): HttpMetricsInterceptor {
  const labelNames = ['method', 'route', 'status_code'];
  return new HttpMetricsInterceptor(
    new Histogram({ name: HTTP_REQUEST_DURATION_SECONDS, help: 'h', labelNames, registers: [registry] }),
    new Counter({ name: HTTP_REQUESTS_TOTAL, help: 'h', labelNames, registers: [registry] }),
    new Reflector(),
  );
}

async function request(
  controller: new () => object,
  handler: () => void,
  handle: () => Observable<unknown>,
  statusCode = 200,
): Promise<Registry> {
  const registry = new Registry();
  const interceptor = interceptorFor(registry);
  const context = new ExecutionContextHost(
    [{ method: 'GET', path: '/products/abc' }, { statusCode }],
    controller,
    handler,
  );
  await lastValueFrom(interceptor.intercept(context, { handle }), { defaultValue: undefined }).catch(() => undefined);
  return registry;
}

async function countedLabels(registry: Registry): Promise<unknown[]> {
  const { values } = await registry.getSingleMetric(HTTP_REQUESTS_TOTAL)!.get();
  return values.map((sample) => sample.labels);
}

describe('HttpMetricsInterceptor', () => {
  it('labels a success with the status on the response', async () => {
    const registry = await request(
      ProductsController,
      ProductsController.prototype.findOne,
      () => of({ id: 'abc' }),
      201,
    );

    expect(await countedLabels(registry)).toEqual([{ method: 'GET', route: '/products/:idOrSlug', status_code: 201 }]);
  });

  describe('on error', () => {
    const errors: Record<string, () => Error> = {
      'not-found': () => new NotFoundException(),
      'business-rule': () => new DomainError('total too low'),
      'stalled-clock': () => new ClockStalledError('deadline'),
      'breaker-open': () => new ServiceUnavailableException(),
      'too-large': () => Object.assign(new Error('too large'), { expose: true, status: 413 }),
      bug: () => new Error('pool exhausted'),
      'own-filter': () => new BusyError('stock rows are locked'),
    };

    @Controller('errors')
    class ErrorsController {
      @Get(':name')
      fail(@Param('name') name: string): never {
        throw errors[name]();
      }
    }

    @Catch(BusyError)
    class BusyFilter extends HttpExceptionFilter {
      override catch(_error: BusyError, host: ArgumentsHost): void {
        super.catch(new ServiceUnavailableException(), host);
      }
    }

    const registry = new Registry();
    let app: INestApplication;

    beforeAll(async () => {
      const module = await Test.createTestingModule({ controllers: [ErrorsController] }).compile();
      app = module.createNestApplication({ logger: false });
      const filterDeps = [
        fakePinoLogger(),
        { isActive: () => false, getId: () => undefined, get: () => undefined } as unknown as ClsService,
        fakeConfigService({ 'app.env': 'test' }),
      ] as const;
      app.useGlobalFilters(new HttpExceptionFilter(...filterDeps), new BusyFilter(...filterDeps));
      app.useGlobalInterceptors(interceptorFor(registry));
      await app.listen(0, '127.0.0.1');
    });
    afterAll(() => app.close());

    it.each([
      ['not-found', 404],
      ['business-rule', 422],
      ['stalled-clock', 503],
      ['breaker-open', 503],
      ['too-large', 413],
      ['bug', 500],
      ['own-filter', 503],
    ])('counts %s under the %i the client was sent', async (name, status) => {
      registry.resetMetrics();

      const answer = await supertest(app.getHttpServer() as Server).get(`/errors/${name}`);

      expect(answer.status).toBe(status);
      const labels = { method: 'GET', route: '/errors/:name', status_code: status };
      await expect.poll(() => countedLabels(registry)).toEqual([labels]);
      expect(await registry.metrics()).toContain(
        `${HTTP_REQUEST_DURATION_SECONDS}_count{method="GET",route="/errors/:name",status_code="${status}"} 1`,
      );
    });

    it('still counts a request whose client left before it failed', async () => {
      const left = new Registry();
      const response = Object.assign(new EventEmitter(), { statusCode: 200, closed: true });
      const context = new ExecutionContextHost(
        [{ method: 'GET', path: '/products/abc' }, response],
        ProductsController,
        ProductsController.prototype.findOne,
      );
      const failing = interceptorFor(left).intercept(context, { handle: () => throwError(() => new Error('late')) });

      await lastValueFrom(failing).catch(() => (response.statusCode = 500));

      await expect
        .poll(() => countedLabels(left))
        .toEqual([{ method: 'GET', route: '/products/:idOrSlug', status_code: 500 }]);
    });
  });

  it('does not measure the scrape endpoint itself', async () => {
    const registry = await request(MetricsController, MetricsController.prototype.index, () => of('# metrics'));

    expect(await countedLabels(registry)).toEqual([]);
  });
});

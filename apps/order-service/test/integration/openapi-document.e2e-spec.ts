import type { NestExpressApplication } from '@nestjs/platform-express';
import type { OpenAPIObject } from '@nestjs/swagger';
import { beforeAll, describe, expect, it } from 'vitest';
import { createOpenApiDocument } from '../../src/app.setup';
import { closeAppAfterAll, createTestAppWithPool } from '../setup/harness';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
// Every service built on the platform publishes these alongside its own.
const PLATFORM_ROUTE = / \/(health\/|metrics$)/;

// The routes moved from the api with their published contract; a client generated from the api's
// old document must find every one of them here, and nothing internal.
describe('Published API document (integration)', () => {
  let app: NestExpressApplication;
  let document: OpenAPIObject;

  beforeAll(async () => {
    app = (await createTestAppWithPool()).app as NestExpressApplication;
    // The same builder main.ts serves at /docs.
    document = createOpenApiDocument(app);
  });
  closeAppAfterAll(() => app);

  const operations = (): string[] =>
    Object.entries(document.paths).flatMap(([path, item]) =>
      HTTP_METHODS.filter((method) => item[method]).map((method) => `${method.toUpperCase()} ${path}`),
    );

  it('documents exactly the eleven order routes besides the platform ones', () => {
    expect(
      operations()
        .filter((operation) => !PLATFORM_ROUTE.test(operation))
        .sort(),
    ).toEqual(
      [
        'GET /admin/orders',
        'GET /admin/orders/{id}',
        'GET /orders',
        'GET /orders/checkouts/{id}',
        'GET /orders/{id}',
        'POST /admin/orders/{id}/cancel',
        'POST /admin/orders/{id}/refund',
        'POST /admin/orders/{id}/refund/settlement',
        'POST /orders',
        'POST /orders/{id}/cancel',
        'POST /orders/{id}/pay',
      ].sort(),
    );
  });

  it('tells a client that checkout, cancel and refund can answer 503 with Retry-After', () => {
    const refund = '/admin/orders/{id}/refund';
    for (const path of ['/orders', '/orders/{id}/cancel', refund, `${refund}/settlement`]) {
      const unavailable = document.paths[path].post?.responses['503'] as { headers?: Record<string, unknown> };
      expect(unavailable, path).toBeDefined();
      expect(unavailable.headers, path).toHaveProperty('Retry-After');
    }
  });

  it('documents the cursor on both order lists, and the count fields as null in cursor mode', () => {
    for (const path of ['/orders', '/admin/orders']) {
      const parameters = (document.paths[path].get?.parameters ?? []) as {
        name: string;
        in: string;
        schema?: { default?: unknown };
      }[];
      expect(parameters, path).toContainEqual(expect.objectContaining({ name: 'cursor', in: 'query' }));
      // A client that fills in documented defaults would send page=1 beside the cursor and get a 400.
      expect(parameters.find((parameter) => parameter.name === 'page')?.schema?.default, path).toBeUndefined();
    }
    const page = document.components?.schemas?.PaginatedOrdersResponseDto as {
      properties: Record<string, Record<string, unknown>>;
    };
    const nullable = (field: string) => {
      const schema = page.properties[field];
      return schema.nullable === true || (Array.isArray(schema.type) && schema.type.includes('null'));
    };

    expect(['nextCursor', 'total', 'page', 'totalPages'].filter(nullable)).toEqual([
      'nextCursor',
      'total',
      'page',
      'totalPages',
    ]);
    expect(nullable('pageSize')).toBe(false);
  });

  it('documents both answers a refund can settle with: 200 refunded, 202 still running', () => {
    const { responses } = document.paths['/admin/orders/{id}/refund'].post ?? { responses: {} };

    expect(Object.keys(responses)).toEqual(expect.arrayContaining(['200', '202', '404', '409', '503']));
  });
});

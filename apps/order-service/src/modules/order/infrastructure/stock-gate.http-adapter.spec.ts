import type { ClsService } from 'nestjs-cls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CircuitBreakerFactory } from '@jcool/platform/resilience';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { createStockGateAdapter } from './stock-gate.http-adapter';

const TOKEN = 'order-to-inventory-token-order-to-inventory';
const ADMISSION = {
  orderId: '01a2ba95-d0b7-7450-b3d4-8a7aea122401',
  userId: '01a2ba95-d0b7-7450-b3d4-8a7aea122403',
  lines: [{ skuId: '01a2ba95-d0b7-7450-b3d4-8a7aea122402', quantity: 2 }],
  userLimit: 3,
  holdMs: 15_000,
  audit: true,
};

const json = (status: number, body: unknown) => () => Promise.resolve(Response.json(body, { status }));
const admitted = json(200, { decision: 'ADMITTED', soldOut: [] });

function build(answer: (url: URL, init: RequestInit) => Promise<Response>, timeoutMs = 500) {
  const fetchMock = vi.fn(answer);
  vi.stubGlobal('fetch', fetchMock);
  const config = fakeConfigService({
    'resilience.breaker.enabled': true,
    'resilience.breaker.timeoutMs': 3_000,
    'resilience.breaker.errorThresholdPercentage': 50,
    'resilience.breaker.resetTimeoutMs': 60_000,
    'resilience.breaker.rollingWindowMs': 10_000,
    'resilience.breaker.volumeThreshold': 2,
    'inventoryService.url': 'http://inventory-service:3000',
    'inventoryService.token': TOKEN,
    'stockGate.timeoutMs': timeoutMs,
  });
  const cls = { exit: <T>(run: () => T): T => run(), isActive: () => true, getId: () => 'req-uuid' };
  const breakers = new CircuitBreakerFactory(config, fakeMetricsPort(), fakePinoLogger(), cls as unknown as ClsService);
  const warn = vi.fn();
  const adapter = createStockGateAdapter(config, breakers, cls as unknown as ClsService, fakePinoLogger({ warn }));
  return { adapter, fetchMock, warn };
}

describe('StockGateHttpAdapter', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks with variant ids, the caller token and the request id', async () => {
    const { adapter, fetchMock } = build(admitted);

    await expect(adapter.admit(ADMISSION)).resolves.toBe('ADMITTED');

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://inventory-service:3000/internal/v1/stock/gate/admit');
    expect(JSON.parse(init.body as string)).toEqual({
      orderId: ADMISSION.orderId,
      userId: ADMISSION.userId,
      lines: [{ variantId: ADMISSION.lines[0].skuId, quantity: 2 }],
      userLimit: 3,
      holdMs: 15_000,
      audit: true,
    });
    expect(init.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'x-request-id': 'req-uuid' });
  });

  it('passes a refusal on', async () => {
    const { adapter } = build(json(200, { decision: 'SOLD_OUT', soldOut: [ADMISSION.lines[0].skuId] }));

    await expect(adapter.admit(ADMISSION)).resolves.toBe('SOLD_OUT');
  });

  it.each<[string, () => Promise<Response>]>([
    ['the service is down', () => Promise.reject(new TypeError('fetch failed'))],
    ['it answers 500', json(500, {})],
    ['it predates the gate', json(404, { statusCode: 404 })],
    ['it refuses the request', json(400, { statusCode: 400 })],
    ['it names a decision the contract does not', json(200, { decision: 'MAYBE', soldOut: [] })],
  ])('answers UNAVAILABLE when %s', async (_case, answer) => {
    const { adapter, warn } = build(answer);

    await expect(adapter.admit(ADMISSION)).resolves.toBe('UNAVAILABLE');
    expect(warn).toHaveBeenCalledOnce();
  });

  it('waits no longer than its timeout', async () => {
    const { adapter } = build(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason as Error));
        }),
      50,
    );
    const started = Date.now();

    await expect(adapter.admit(ADMISSION)).resolves.toBe('UNAVAILABLE');

    expect(Date.now() - started).toBeLessThan(400);
  });

  it('stops asking a gate that keeps failing', async () => {
    const { adapter, fetchMock } = build(json(503, {}));
    for (let i = 0; i < 4; i++) await adapter.admit(ADMISSION);
    const reached = fetchMock.mock.calls.length;

    await expect(adapter.admit(ADMISSION)).resolves.toBe('UNAVAILABLE');

    expect(fetchMock).toHaveBeenCalledTimes(reached);
  });

  it('cancels by order, and never fails the checkout over it', async () => {
    const accepted = build(() => Promise.resolve(new Response(null, { status: 204 })));
    const down = build(() => Promise.reject(new TypeError('fetch failed')));

    await expect(down.adapter.cancel(ADMISSION.orderId)).resolves.toBeUndefined();
    expect(down.warn).toHaveBeenCalledOnce();

    vi.stubGlobal('fetch', accepted.fetchMock);
    await accepted.adapter.cancel(ADMISSION.orderId);
    expect(accepted.warn).not.toHaveBeenCalled();
    const [url, init] = accepted.fetchMock.mock.calls[0];
    expect(String(url)).toContain('/internal/v1/stock/gate/cancel');
    expect(JSON.parse(init.body as string)).toEqual({ orderId: ADMISSION.orderId });
  });
});

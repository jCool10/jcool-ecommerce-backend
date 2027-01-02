import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import type { Counter } from 'prom-client';
import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { CheckoutAdmissionMiddleware } from './checkout-admission.middleware';

class FakeResponse extends EventEmitter {
  readonly setHeader = vi.fn();
  readonly status = vi.fn(() => this);
  readonly json = vi.fn();
}

const ASYNC = { prefer: 'respond-async' };

function build(maxInFlight: number, intake = { enabled: false, maxInFlight: 0 }) {
  const refused = { inc: vi.fn() };
  const warn = vi.fn();
  const middleware = new CheckoutAdmissionMiddleware(
    fakeConfigService({ checkoutSaga: { maxInFlight, retryAfterSec: 5 }, checkoutIntake: intake }),
    refused as unknown as Counter<string>,
    fakePinoLogger({ warn }),
  );
  const send = (method = 'POST', path = '/orders', headers: Record<string, string> = {}) => {
    const res = new FakeResponse();
    const next = vi.fn();
    middleware.handle({ method, path, url: path, headers } as unknown as Request, res as unknown as Response, next);
    return { res, next };
  };
  return { send, sendAsync: () => send('POST', '/orders', ASYNC), refused, warn };
}

describe('CheckoutAdmissionMiddleware', () => {
  it('answers the checkout over the limit 503 with the checkout’s own Retry-After', () => {
    const { send, refused } = build(2);
    const admitted = [send(), send()];

    const over = send();

    for (const { next } of admitted) expect(next).toHaveBeenCalledOnce();
    expect(over.next).not.toHaveBeenCalled();
    expect(over.res.status).toHaveBeenCalledWith(503);
    expect(over.res.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(over.res.json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 503, path: '/orders' }));
    expect(refused.inc).toHaveBeenCalledExactlyOnceWith({ limit: 'in_flight' });
  });

  it('gives the place back once per closed response', () => {
    const { send } = build(1);
    const first = send();

    first.res.emit('close');
    first.res.emit('close');

    expect(send().next).toHaveBeenCalledOnce();
    expect(send().next).not.toHaveBeenCalled();
  });

  it('counts every spelling the router takes for a checkout', () => {
    for (const path of ['/orders/', '/Orders']) {
      const { send } = build(1);
      send();
      expect(send('POST', path).next, path).not.toHaveBeenCalled();
    }
  });

  it('lets payments, cancels and reads through while checkouts are full', () => {
    const { send } = build(1);
    send();

    for (const [method, path] of [
      ['GET', '/orders'],
      ['GET', '/orders/1'],
      ['POST', '/orders/1/pay'],
      ['POST', '/orders/1/cancel'],
    ]) {
      expect(send(method, path).next, `${method} ${path}`).toHaveBeenCalledOnce();
    }
  });

  it('admits everything at 0', () => {
    const { send, refused } = build(0);

    for (let i = 0; i < 100; i++) expect(send().next).toHaveBeenCalledOnce();
    expect(refused.inc).not.toHaveBeenCalled();
  });

  it('queues a checkout while those that wait for an answer are full, up to a limit of its own', () => {
    const { send, sendAsync, refused } = build(1, { enabled: true, maxInFlight: 1 });
    send();

    expect(sendAsync().next).toHaveBeenCalledOnce();
    expect(sendAsync().next).not.toHaveBeenCalled();
    expect(refused.inc).toHaveBeenCalledExactlyOnceWith({ limit: 'intake_in_flight' });
  });

  it('counts an async checkout with the others while the queue is off, as it will wait like them', () => {
    const { send, sendAsync, refused } = build(1, { enabled: false, maxInFlight: 5 });
    send();

    expect(sendAsync().next).not.toHaveBeenCalled();
    expect(refused.inc).toHaveBeenCalledExactlyOnceWith({ limit: 'in_flight' });
  });

  it('logs a burst of refusals once', () => {
    const { send, warn } = build(1);
    for (let i = 0; i < 20; i++) send();

    expect(warn).toHaveBeenCalledOnce();
  });
});

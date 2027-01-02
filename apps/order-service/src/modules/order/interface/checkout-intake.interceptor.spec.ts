import type { ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import type { CheckoutIntakeQueryService } from '../application/checkout-intake-query.service';
import type { RequestKeyTarget } from '../application/ports/checkout-intake-repository.port';
import type { QueueCheckoutUseCase } from '../application/use-cases';
import { CheckoutIntakeInterceptor } from './checkout-intake.interceptor';

const KEY = '9f8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const QUEUED = { kind: 'queued', intake: { id: 'intake-1' } } as RequestKeyTarget;
const ORDER: RequestKeyTarget = { kind: 'order', orderId: 'order-1' };

interface Scene {
  enabled?: boolean;
  async?: boolean;
  known?: RequestKeyTarget | null;
  accepted?: RequestKeyTarget;
  ip?: string;
}

function build({ enabled = true, async = true, known = null, accepted = QUEUED, ip = '::ffff:203.0.113.7' }: Scene) {
  const execute = vi.fn().mockResolvedValue(accepted);
  const handle = vi.fn(() => of('handled'));
  const response = {
    status: vi.fn().mockReturnThis(),
    setHeader: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  const view = { id: 'intake-1', status: 'QUEUED', createdAt: new Date(0), expiresAt: new Date(75_000) };
  const interceptor = new CheckoutIntakeInterceptor(
    {
      findByKey: vi.fn().mockResolvedValue(known),
      toView: vi.fn().mockResolvedValue(view),
    } as unknown as CheckoutIntakeQueryService,
    { execute } as unknown as QueueCheckoutUseCase,
    fakeConfigService({ checkoutIntake: { enabled } }),
  );
  const request = {
    user: { userId: 'u1' },
    idempotencyKey: KEY,
    headers: async ? { prefer: 'respond-async' } : {},
    ip,
  };
  const context = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ExecutionContext;
  const run = async () => lastValueFrom(await interceptor.intercept(context, { handle }));
  return { run, execute, handle, response };
}

describe('CheckoutIntakeInterceptor', () => {
  it('queues an async checkout and answers 202 with where to follow it', async () => {
    const { run, execute, handle, response } = build({});

    await run();

    expect(execute).toHaveBeenCalledExactlyOnceWith({
      userId: 'u1',
      idempotencyKey: KEY,
      clientNetwork: '203.0.113.7',
    });
    expect(response.status).toHaveBeenCalledExactlyOnceWith(202);
    expect(response.setHeader.mock.calls).toEqual([
      ['Preference-Applied', 'respond-async'],
      ['Location', '/orders/checkouts/intake-1'],
    ]);
    expect(response.json).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'intake-1', expiresAt: '1970-01-01T00:01:15.000Z' }),
    );
    expect(handle).not.toHaveBeenCalled();
  });

  it.each([
    ['without the header', { async: false }],
    ['with the queue off', { enabled: false }],
    ['under the key of an order', { known: ORDER }],
  ])('leaves a checkout %s to the synchronous path', async (_name, scene) => {
    const { run, execute, handle, response } = build(scene);

    await run();

    expect(handle).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(response.status).not.toHaveBeenCalled();
  });

  it('leaves the key to the synchronous path when an order took it while it was being queued', async () => {
    const { run, handle } = build({ accepted: ORDER });

    await run();

    expect(handle).toHaveBeenCalledOnce();
  });

  it.each([
    ['again', {}],
    ['without the header', { async: false }],
    ['with the queue off', { enabled: false }],
  ])('answers 202 for the key of a queued checkout sent %s, and queues nothing', async (_name, scene) => {
    const { run, execute, handle, response } = build({ known: QUEUED, ...scene });

    await run();

    expect(response.status).toHaveBeenCalledExactlyOnceWith(202);
    expect(execute).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
  });
});

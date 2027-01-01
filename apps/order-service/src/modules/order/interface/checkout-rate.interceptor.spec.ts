import type { ExecutionContext } from '@nestjs/common';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { CheckoutOverloadedError } from '../application/checkout-unavailable.error';
import type { IdempotencyStorePort } from '../application/ports/idempotency-store.port';
import type { OrderRepositoryPort } from '../application/ports/order-repository.port';
import { CheckoutRateInterceptor } from './checkout-rate.interceptor';

const KEY = '9f8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

function build({ room, claimed, placed }: { room: boolean; claimed?: boolean; placed?: boolean }) {
  const findByScopeAndKey = vi.fn().mockResolvedValue(claimed ? { id: 'claim-1' } : null);
  const findByIdempotencyKey = vi.fn().mockResolvedValue(placed ? { id: 'order-1' } : null);
  const recordRefusal = vi.fn();
  const handle = vi.fn(() => of('handled'));
  const interceptor = new CheckoutRateInterceptor(
    { hasRoom: vi.fn().mockResolvedValue(room), spend: vi.fn(), recordRefusal },
    { findByScopeAndKey } as unknown as IdempotencyStorePort,
    { findByIdempotencyKey } as unknown as OrderRepositoryPort,
  );
  const request = { user: { userId: 'u1' }, idempotencyKey: KEY };
  const context = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
  return {
    run: () => interceptor.intercept(context, { handle }),
    handle,
    recordRefusal,
    findByScopeAndKey,
    findByIdempotencyKey,
  };
}

describe('CheckoutRateInterceptor', () => {
  it('lets a checkout through without reading Postgres while there is room', async () => {
    const { run, handle, findByScopeAndKey, findByIdempotencyKey } = build({ room: true });

    await run();

    expect(handle).toHaveBeenCalledOnce();
    expect(findByScopeAndKey).not.toHaveBeenCalled();
    expect(findByIdempotencyKey).not.toHaveBeenCalled();
  });

  it('refuses and counts a new key once the rate is spent', async () => {
    const { run, handle, recordRefusal, findByScopeAndKey, findByIdempotencyKey } = build({ room: false });

    await expect(run()).rejects.toBeInstanceOf(CheckoutOverloadedError);

    expect(findByScopeAndKey).toHaveBeenCalledExactlyOnceWith('user:u1', KEY);
    expect(findByIdempotencyKey).toHaveBeenCalledExactlyOnceWith('u1', KEY);
    expect(recordRefusal).toHaveBeenCalledOnce();
    expect(handle).not.toHaveBeenCalled();
  });

  it.each([
    ['has an answer stored or a request running', { claimed: true }],
    ['already placed an order', { placed: true }],
  ])('lets a key through that %s, and counts no refusal', async (_name, seen) => {
    const { run, handle, recordRefusal } = build({ room: false, ...seen });

    await run();

    expect(handle).toHaveBeenCalledOnce();
    expect(recordRefusal).not.toHaveBeenCalled();
  });
});

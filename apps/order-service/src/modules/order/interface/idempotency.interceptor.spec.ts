import { CallHandler, ConflictException, ExecutionContext } from '@nestjs/common';
import type { Response } from 'express';
import type { ClsService } from 'nestjs-cls';
import { firstValueFrom, of, throwError } from 'rxjs';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { computeRequestHash } from '../../../shared/idempotency';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { IdempotencyRecord, IdempotencyStorePort } from '../application/ports/idempotency-store.port';
import { IdempotencyInterceptor } from './idempotency.interceptor';

const USER = { userId: 'u1', role: 'CUSTOMER', jti: 'j', exp: 1 };
const KEY = '9f8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const SCOPE = 'user:u1';

type StoreMock = { [K in keyof IdempotencyStorePort]: ReturnType<typeof vi.fn> };

function makeStore(): StoreMock {
  return {
    tryInsertInProgress: vi.fn(),
    findByScopeAndKey: vi.fn(),
    markCompleted: vi.fn().mockResolvedValue(undefined),
    deleteInProgress: vi.fn().mockResolvedValue(undefined),
    deleteExpiredInProgress: vi.fn().mockResolvedValue(1),
    deleteExpired: vi.fn().mockResolvedValue(0),
  };
}

function record(): IdempotencyRecord {
  return {
    id: 'rec1',
    scope: SCOPE,
    key: KEY,
    requestHash: computeRequestHash('POST', '/orders', SCOPE, {}),
    status: 'IN_PROGRESS',
    responseStatus: null,
    responseBody: null,
    orderId: null,
    method: 'POST',
    path: '/orders',
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
  };
}

function build(store: StoreMock) {
  const cls = { set: vi.fn(), isActive: () => true, get: vi.fn() } as unknown as ClsService;
  const warn = vi.fn();
  const interceptor = new IdempotencyInterceptor(
    store as unknown as IdempotencyStorePort,
    cls,
    fakePinoLogger({ warn }),
  );
  return { interceptor, warn };
}

function context(): ExecutionContext {
  const request = { method: 'POST', path: '/orders', headers: {}, body: {}, user: USER, idempotencyKey: KEY };
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ExecutionContext;
}

describe('IdempotencyInterceptor', () => {
  it('answers 409 without reclaiming while the row is still inside its lease', async () => {
    const store = makeStore();
    store.tryInsertInProgress.mockResolvedValue(null);
    store.findByScopeAndKey.mockResolvedValue(record());
    const { interceptor } = build(store);
    const handle = vi.fn(() => of({}));
    const handler: CallHandler = { handle };

    await expect(interceptor.intercept(context(), handler)).rejects.toBeInstanceOf(ConflictException);
    expect(store.deleteExpiredInProgress).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
  });

  it('reclaims a row once its in-progress lease has passed', async () => {
    const store = makeStore();
    const stale = { ...record(), createdAt: new Date(Date.now() - 60_000) };
    store.tryInsertInProgress.mockResolvedValue(stale);
    store.findByScopeAndKey.mockResolvedValue(stale);
    const { interceptor } = build(store);
    const handle = vi.fn(() => of({ ok: true }));
    const handler: CallHandler = { handle };

    const obs = await interceptor.intercept(context(), handler);

    await expect(firstValueFrom(obs)).resolves.toEqual({ ok: true });
    expect(store.deleteExpiredInProgress).toHaveBeenCalledExactlyOnceWith(SCOPE, KEY, expect.any(Date));
    expect(handle).toHaveBeenCalledOnce();
  });

  it('replays a completed request without claiming the key again', async () => {
    const store = makeStore();
    store.tryInsertInProgress.mockRejectedValue(new Error('a replay claimed the key'));
    store.findByScopeAndKey.mockResolvedValue({
      ...record(),
      status: 'COMPLETED',
      responseStatus: 201,
      responseBody: { id: 'order-1' },
    });
    const { interceptor } = build(store);
    const handle = vi.fn(() => of({}));

    const http = context();

    await interceptor.intercept(http, { handle });

    const response = http.switchToHttp().getResponse<{ status: Mock; json: Mock }>();
    expect(response.status).toHaveBeenCalledExactlyOnceWith(201);
    expect(response.json).toHaveBeenCalledExactlyOnceWith({ id: 'order-1' });
    expect(store.tryInsertInProgress).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
  });

  it('returns 409 when the row vanished between the failed insert and the read', async () => {
    const store = makeStore();
    store.tryInsertInProgress.mockResolvedValue(null);
    store.findByScopeAndKey.mockResolvedValue(null);
    const { interceptor } = build(store);
    const handler: CallHandler = { handle: vi.fn(() => of({})) };

    await expect(interceptor.intercept(context(), handler)).rejects.toBeInstanceOf(ConflictException);
  });

  it('drops only its own claim when the handler fails', async () => {
    const store = makeStore();
    store.tryInsertInProgress.mockResolvedValue({ ...record(), id: 'claim-7' });
    const { interceptor } = build(store);
    const boom = new Error('boom');

    const obs = await interceptor.intercept(context(), { handle: vi.fn(() => throwError(() => boom)) });

    await expect(firstValueFrom(obs)).rejects.toBe(boom);
    expect(store.deleteInProgress).toHaveBeenCalledExactlyOnceWith('claim-7');
  });

  it('still propagates the original error when the IN_PROGRESS cleanup itself fails', async () => {
    const store = makeStore();
    store.tryInsertInProgress.mockResolvedValue(record());
    store.deleteInProgress.mockRejectedValue(new Error('connection reset'));
    const { interceptor, warn } = build(store);
    const boom = new Error('boom');

    const obs = await interceptor.intercept(context(), { handle: vi.fn(() => throwError(() => boom)) });

    await expect(firstValueFrom(obs)).rejects.toBe(boom);
    // The key stays claimed until it expires, so the operator needs this line to know why retries 409.
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scope: SCOPE, key: KEY }),
      expect.any(String),
    );
  });
});

import { ConflictException, HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { StockGateMode } from '../../../../config/stock-gate.config';
import type { IntakeOccupancy } from '../../domain/checkout-intake-limits';
import { Order } from '../../domain/order.entity';
import { OrderItem } from '../../domain/order-item.entity';
import type { CheckoutCart } from '../checkout-cart';
import { CheckoutStockGate } from '../checkout-stock-gate';
import { CheckoutOverloadedError } from '../checkout-unavailable.error';
import type {
  AcceptIntakeResult,
  CheckoutIntakeRepositoryPort,
  NewCheckoutIntake,
  RequestKeyTarget,
} from '../ports/checkout-intake-repository.port';
import type { StockGateDecision, StockGatePort } from '../ports/stock-gate.port';
import { QueueCheckoutUseCase } from './queue-checkout.use-case';

const SKU = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INPUT = { userId: 'u1', idempotencyKey: 'key-1', clientNetwork: '203.0.113.7' };
const EMPTY: IntakeOccupancy = { queued: 0, ofNetwork: 0, ofUser: 0 };
const PER_SEC = 8;
const MAX_WAIT_SEC = 60;
const MAX_PER_NETWORK = 24;

interface Scene {
  occupancy?: Partial<IntakeOccupancy>;
  gateMode?: StockGateMode;
  decision?: StockGateDecision;
  accepts?: AcceptIntakeResult | Error;
  keyTarget?: RequestKeyTarget;
}

function build({ occupancy, gateMode = 'off', decision = 'ADMITTED', accepts, keyTarget }: Scene = {}) {
  const accept = vi.fn((intake: NewCheckoutIntake): Promise<AcceptIntakeResult> => {
    if (accepts instanceof Error) return Promise.reject(accepts);
    return Promise.resolve(
      accepts ?? { kind: 'accepted', intake: { ...intake, status: 'QUEUED', code: null, leaseUntil: null }, ahead: 7 },
    );
  });
  const toDraft = vi.fn().mockResolvedValue(Order.create('u1', 'VND', [OrderItem.of(SKU, 'Widget', 100_000, 2)]));
  const admit = vi.fn<StockGatePort['admit']>().mockResolvedValue(decision);
  const cancel = vi.fn<StockGatePort['cancel']>().mockResolvedValue(undefined);
  const recordRefusal = vi.fn();
  const metrics = fakeMetricsPort();
  const config = fakeConfigService({
    checkoutIntake: { maxWaitSec: MAX_WAIT_SEC, maxPerNetwork: MAX_PER_NETWORK },
    checkoutSaga: { admitPerSec: PER_SEC, tryTimeoutMs: 3_000, reserveWaitMs: 6_000 },
    'stockGate.mode': gateMode,
  });
  const useCase = new QueueCheckoutUseCase(
    {
      occupancy: vi.fn().mockResolvedValue({ ...EMPTY, ...occupancy }),
      findByKey: vi.fn().mockResolvedValue(keyTarget ?? null),
      accept,
    } as unknown as CheckoutIntakeRepositoryPort,
    { toDraft } as unknown as CheckoutCart,
    new CheckoutStockGate({ admit, cancel }, metrics, config),
    { hasRoom: vi.fn(), spend: vi.fn(), takeTurn: vi.fn(), recordRefusal },
    { mint: (n = 1) => Promise.resolve(Array.from({ length: n }, (_, i) => `minted-${i + 1}`)) },
    metrics,
    config,
    fakePinoLogger(),
  );
  return { run: () => useCase.execute(INPUT), accept, toDraft, admit, cancel, recordRefusal, metrics };
}

const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe('QueueCheckoutUseCase', () => {
  it('accepts the cart as priced now, to end within the longest wait and its slack', async () => {
    const { run, accept, admit } = build();

    await expect(run()).resolves.toMatchObject({ kind: 'queued', intake: { id: 'minted-1', status: 'QUEUED' } });

    const [intake] = accept.mock.calls[0];
    expect(intake).toMatchObject({
      orderId: 'minted-2',
      lines: [{ skuId: SKU, productName: 'Widget', unitPriceMinor: 100_000, quantity: 2 }],
    });
    expect(intake.expiresAt.getTime() - intake.createdAt.getTime()).toBe((MAX_WAIT_SEC + 15) * 1000);
    expect(accept).toHaveBeenCalledWith(expect.anything(), INPUT.clientNetwork, {
      queued: PER_SEC * MAX_WAIT_SEC,
      perNetwork: MAX_PER_NETWORK,
      perUser: 3,
    });
    expect(admit).not.toHaveBeenCalled();
  });

  it('refuses a full queue with a 503 before it reads the cart', async () => {
    const { run, toDraft, recordRefusal } = build({ occupancy: { queued: PER_SEC * MAX_WAIT_SEC } });

    await expect(run()).rejects.toBeInstanceOf(CheckoutOverloadedError);

    expect(toDraft).not.toHaveBeenCalled();
    expect(recordRefusal).toHaveBeenCalledExactlyOnceWith('queue');
  });

  it('answers a buyer or a network over its own share as such, even when the queue is full too', async () => {
    const queued = PER_SEC * MAX_WAIT_SEC;
    const user = build({ occupancy: { queued, ofUser: 3 } });
    const network = build({ occupancy: { queued, ofNetwork: MAX_PER_NETWORK } });

    expect(await errorOf(user.run())).toBeInstanceOf(ConflictException);
    expect(((await errorOf(network.run())) as HttpException).getStatus()).toBe(429);
    expect(network.metrics.recordRateLimitRejection).toHaveBeenCalledExactlyOnceWith('checkout_network', '/orders');
    expect(network.recordRefusal).not.toHaveBeenCalled();
  });

  it('keeps the place at the stock gate for the whole wait', async () => {
    const { run, admit, cancel } = build({ gateMode: 'enforce' });

    await run();

    expect(admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ orderId: 'minted-2', holdMs: 90_000 }));
    expect(cancel).not.toHaveBeenCalled();
  });

  it.each(['SOLD_OUT', 'USER_LIMIT'] as const)('accepts nothing when the gate says %s', async (decision) => {
    const { run, accept } = build({ gateMode: 'enforce', decision });

    await expect(run()).rejects.toBeInstanceOf(ConflictException);

    expect(accept).not.toHaveBeenCalled();
  });

  it.each<[string, Scene]>([
    ['the queue is full', { occupancy: { queued: PER_SEC * MAX_WAIT_SEC } }],
    ['the buyer has no place left', { occupancy: { ofUser: 3 } }],
    ['the last one is taken', { gateMode: 'enforce', decision: 'SOLD_OUT' }],
    ['the gate has no place left for the buyer', { gateMode: 'enforce', decision: 'USER_LIMIT' }],
  ])('answers with the checkout its twin was accepted for when %s', async (_name, scene) => {
    const keyTarget: RequestKeyTarget = { kind: 'order', orderId: 'order-9' };
    const { run, accept, recordRefusal } = build({ ...scene, keyTarget });

    await expect(run()).resolves.toBe(keyTarget);

    expect(accept).not.toHaveBeenCalled();
    expect(recordRefusal).not.toHaveBeenCalled();
  });

  it('accepts without a place while the gate does not answer', async () => {
    const { run, accept } = build({ gateMode: 'enforce', decision: 'UNAVAILABLE' });

    await run();

    expect(accept).toHaveBeenCalledOnce();
  });

  it('does not ask a gate in shadow', async () => {
    const { run, admit } = build({ gateMode: 'shadow' });

    await run();

    expect(admit).not.toHaveBeenCalled();
  });

  it.each<[string, AcceptIntakeResult | Error]>([
    ['the limits refuse it', { kind: 'refused', reason: 'QUEUE_FULL', occupancy: EMPTY }],
    ['the key was taken meanwhile', { kind: 'key-taken', target: { kind: 'order', orderId: 'order-9' } }],
    ['the write fails', new Error('connection reset')],
  ])('gives the place at the gate back when %s', async (_name, accepts) => {
    const { run, cancel } = build({ gateMode: 'enforce', accepts });

    await errorOf(run());

    expect(cancel).toHaveBeenCalledExactlyOnceWith('minted-2');
  });
});

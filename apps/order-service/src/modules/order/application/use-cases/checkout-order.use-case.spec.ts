import {
  ConflictException,
  HttpException,
  InternalServerErrorException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ClsService } from 'nestjs-cls';
import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { StockGateMode } from '../../../../config/stock-gate.config';
import type { ReserveOutcome } from '../../domain/checkout-saga';
import { Order } from '../../domain/order.entity';
import { OrderItem } from '../../domain/order-item.entity';
import { OrderStatus } from '../../domain/order-status';
import { CheckoutCart } from '../checkout-cart';
import { CheckoutStockGate } from '../checkout-stock-gate';
import { CheckoutUnavailableError } from '../checkout-unavailable.error';
import { OrderPlacer } from '../order-placer';
import type { CartSnapshotReaderPort, OrderCartLine } from '../ports/cart-snapshot.port';
import type { CatalogQueryPort, OrderSkuView } from '../ports/catalog-query.port';
import {
  CheckoutEngineUnavailableError,
  CheckoutSagaClosedError,
  type CheckoutSagaEnginePort,
} from '../ports/checkout-saga-engine.port';
import type { IdempotencyStorePort } from '../ports/idempotency-store.port';
import {
  TooManyPendingOrdersError,
  type CreateReservingInput,
  type OrderRepositoryPort,
} from '../ports/order-repository.port';
import type { StockGateDecision, StockGatePort } from '../ports/stock-gate.port';
import { CheckoutOrderUseCase } from './checkout-order.use-case';

const SKU = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_SKU = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SCOPE = 'user:u1';
const KEY = '9f8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const DEADLINE_SEC = 3600;
const MIN_TOTAL = 20_000;
const PLACED_AT = new Date('2026-10-20T08:00:00.000Z');

function skuView(overrides: Partial<OrderSkuView> = {}): OrderSkuView {
  return { skuId: SKU, productName: 'Widget', unitPriceMinor: 100_000, currency: 'VND', isActive: true, ...overrides };
}

const TWO_LINES: OrderCartLine[] = [
  { skuId: SKU, quantity: 1 },
  { skuId: OTHER_SKU, quantity: 1 },
];

function savedOrder(status: OrderStatus, id = 'order-1'): Order {
  return Order.rehydrate({
    id,
    userId: 'u1',
    status,
    currency: 'VND',
    items: [OrderItem.of(SKU, 'Widget', 100_000, 2)],
    totalAmountMinor: 200_000,
    placedAt: PLACED_AT,
    paymentDeadlineAt: new Date(PLACED_AT.getTime() + DEADLINE_SEC * 1000),
  });
}

function build(
  opts: {
    lines?: OrderCartLine[];
    views?: OrderSkuView[];
    /** What tx A finds or writes; `created` false means an order already carried the key. */
    existing?: Order;
    outcome?: ReserveOutcome | Error;
    /** The order as a re-read after the engine answers sees it. */
    reread?: Order;
    noContext?: boolean;
    gateMode?: StockGateMode;
    decision?: StockGateDecision;
    /** What the unlocked reads ahead of the gate see. */
    placedUnderKey?: Order;
    inFlight?: number;
  } = {},
) {
  const createReserving = vi.fn(({ order, ids }: CreateReservingInput) =>
    Promise.resolve(
      opts.existing
        ? { created: false, order: opts.existing }
        : { created: true, order: Order.rehydrate({ ...order, id: ids?.[0] ?? 'order-1', items: [...order.items] }) },
    ),
  );
  const findByIdempotencyKey = vi.fn().mockResolvedValue(opts.placedUnderKey ?? null);
  const countInFlight = vi.fn().mockResolvedValue(opts.inFlight ?? 0);
  const admit = vi.fn<StockGatePort['admit']>().mockResolvedValue(opts.decision ?? 'ADMITTED');
  const cancel = vi.fn<StockGatePort['cancel']>().mockResolvedValue(undefined);
  const spendRate = vi.fn().mockResolvedValue(undefined);
  const mint = vi.fn<(count?: number) => Promise<string[]>>((count = 1) =>
    Promise.resolve(Array.from({ length: count }, (_, i) => `minted-${i + 1}`)),
  );
  const findById = vi.fn().mockResolvedValue(opts.reread ?? null);
  const outcome = opts.outcome ?? 'HELD';
  const reserve = vi.fn(() => (outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome)));
  const markCompleted = vi.fn().mockResolvedValue(undefined);
  const metrics = fakeMetricsPort();

  const repo = {
    createReserving,
    findById,
    findByIdempotencyKey,
    countInFlight,
  } as unknown as OrderRepositoryPort;
  const getLines = vi.fn().mockResolvedValue(opts.lines ?? [{ skuId: SKU, quantity: 2 }]);
  const cart: CartSnapshotReaderPort = { getLines };
  const catalog: CatalogQueryPort = { getSkuViews: vi.fn().mockResolvedValue(opts.views ?? [skuView()]) };
  const engine = { reserve } as unknown as CheckoutSagaEnginePort;
  const store = { markCompleted } as unknown as IdempotencyStorePort;
  const cls = {
    isActive: () => !opts.noContext,
    get: () => ({ scope: SCOPE, key: KEY }),
  } as unknown as ClsService;
  const config = fakeConfigService({
    checkoutSaga: {
      paymentDeadlineSec: DEADLINE_SEC,
      tryTimeoutMs: 3_000,
      reserveWaitMs: 6_000,
      minTotalMinor: MIN_TOTAL,
    },
    'stockGate.mode': opts.gateMode ?? 'off',
  });

  const useCase = new CheckoutOrderUseCase(
    repo,
    new CheckoutCart(cart, catalog, config),
    new OrderPlacer(repo, engine, metrics, fakePinoLogger()),
    store,
    new CheckoutStockGate({ admit, cancel }, metrics, config),
    { hasRoom: vi.fn(), spend: spendRate, takeTurn: vi.fn(), recordRefusal: vi.fn() },
    { mint },
    config,
    cls,
    fakePinoLogger(),
  );
  const spies = {
    createReserving,
    findById,
    findByIdempotencyKey,
    countInFlight,
    getLines,
    mint,
    admit,
    cancel,
    spendRate,
  };
  return { useCase, spies: { ...spies, reserve, markCompleted }, metrics };
}

const statusOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (error: unknown) => {
      if (error instanceof HttpException) return error.getStatus();
      if (error instanceof CheckoutUnavailableError) return 503;
      return error;
    },
  );

describe('CheckoutOrderUseCase', () => {
  it('rejects a cart it cannot price as one order with 400, never writing an order', async () => {
    const carts: Record<string, Parameters<typeof build>[0]> = {
      empty: { lines: [] },
      'mixed currency': { lines: TWO_LINES, views: [skuView(), skuView({ skuId: OTHER_SKU, currency: 'USD' })] },
      unpriced: { views: [skuView({ unitPriceMinor: null })] },
      archived: { views: [skuView({ isActive: false })] },
      'one SKU gone': { lines: TWO_LINES, views: [skuView()] },
      'every SKU gone': { views: [] },
      'line over the quantity cap': { lines: [{ skuId: SKU, quantity: 11 }] },
    };

    const outcomes = await Promise.all(
      Object.entries(carts).map(async ([label, opts]) => {
        const { useCase, spies } = build(opts);
        return [label, await statusOf(useCase.execute('u1')), spies.createReserving.mock.calls.length];
      }),
    );

    expect(outcomes).toEqual(Object.keys(carts).map((label) => [label, 400, 0]));
  });

  it.each([
    ['worth nothing', 0, 1],
    ['one dong short', MIN_TOTAL - 1, 1],
    ['of several units still short', 9_999, 2],
  ])('refuses a cart %s with 422, holding no stock for an order nobody could pay', async (_case, price, quantity) => {
    const { useCase, spies } = build({
      lines: [{ skuId: SKU, quantity }],
      views: [skuView({ unitPriceMinor: price })],
      gateMode: 'enforce',
    });

    const error: unknown = await useCase.execute('u1').catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect((error as UnprocessableEntityException).getResponse()).toEqual({
      code: 'ORDER_TOTAL_TOO_LOW',
      minTotalMinor: MIN_TOTAL,
      currency: 'VND',
    });
    expect(spies.createReserving).not.toHaveBeenCalled();
    expect(spies.admit).not.toHaveBeenCalled();
  });

  it('returns the order the key already placed, though the cart has since become too cheap', async () => {
    const { useCase, spies } = build({
      placedUnderKey: savedOrder(OrderStatus.PENDING, 'order-earlier'),
      views: [skuView({ unitPriceMinor: 1 })],
    });

    await expect(useCase.execute('u1')).resolves.toMatchObject({ id: 'order-earlier' });
    expect(spies.createReserving).not.toHaveBeenCalled();
  });

  it.each([
    ['emptied', { lines: [] }],
    ['left with a variant that is gone', { views: [] }],
  ])('returns the order the key already placed, though the cart was since %s', async (_case, cart) => {
    const { useCase, spies } = build({ placedUnderKey: savedOrder(OrderStatus.PENDING, 'order-earlier'), ...cart });

    await expect(useCase.execute('u1')).resolves.toMatchObject({ id: 'order-earlier' });
    expect(spies.getLines).not.toHaveBeenCalled();
    expect(spies.createReserving).not.toHaveBeenCalled();
  });

  it('takes a cart worth exactly the minimum', async () => {
    const { useCase } = build({
      lines: [{ skuId: SKU, quantity: 1 }],
      views: [skuView({ unitPriceMinor: MIN_TOTAL })],
    });

    await expect(useCase.execute('u1')).resolves.toMatchObject({ totalAmountMinor: MIN_TOTAL });
  });

  it('prices each line from its own SKU, whatever order the batch read came back in', async () => {
    const { useCase } = build({
      lines: [
        { skuId: SKU, quantity: 1 },
        { skuId: OTHER_SKU, quantity: 2 },
      ],
      views: [skuView({ skuId: OTHER_SKU, productName: 'Gadget', unitPriceMinor: 50_000 }), skuView()],
    });

    const view = await useCase.execute('u1');

    expect(view.totalAmountMinor).toBe(100_000 * 1 + 50_000 * 2);
    expect(view.items).toEqual([
      expect.objectContaining({ skuId: SKU, productName: 'Widget', unitPriceMinor: 100_000, quantity: 1 }),
      expect.objectContaining({ skuId: OTHER_SKU, productName: 'Gadget', unitPriceMinor: 50_000, quantity: 2 }),
    ]);
  });

  it('fails loud (500) when the idempotency context is missing, never writing an order', async () => {
    const { useCase, spies } = build({ noContext: true });

    await expect(useCase.execute('u1')).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(spies.createReserving).not.toHaveBeenCalled();
  });

  it('writes the order RESERVING under the key, with its payment deadline', async () => {
    const { useCase, spies } = build();
    const before = Date.now();

    await useCase.execute('u1');

    const [{ order, idempotencyKey }] = spies.createReserving.mock.calls[0] as unknown as [
      { order: Order; idempotencyKey: string },
    ];
    expect(idempotencyKey).toBe(KEY);
    expect(order.status).toBe(OrderStatus.RESERVING);
    const placedAt = (order.placedAt as Date).getTime();
    expect(placedAt).toBeGreaterThanOrEqual(before);
    expect(order.paymentDeadlineAt?.getTime()).toBe(placedAt + DEADLINE_SEC * 1000);
  });

  it('starts the saga from the saved order', async () => {
    const { useCase, spies } = build();

    await useCase.execute('u1');

    const [start] = spies.reserve.mock.calls[0] as unknown as [Record<string, unknown>];
    const [{ order }] = spies.createReserving.mock.calls[0] as unknown as [{ order: Order }];
    expect(start).toEqual({
      mode: 'checkout',
      orderId: 'order-1',
      userId: 'u1',
      lines: [{ skuId: SKU, quantity: 2 }],
      totalMinor: 200_000,
      currency: 'VND',
      placedAt: order.placedAt,
      deadlineAt: order.paymentDeadlineAt,
      tryStartedAt: expect.any(Date) as Date,
    });
  });

  it('starts the Try budget after the order is written, not when the order was stamped', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-03T00:00:00.000Z') });
    try {
      const { useCase, spies } = build();
      spies.createReserving.mockImplementationOnce(({ order }: { order: Order }) => {
        vi.setSystemTime(new Date('2026-03-03T00:00:01.500Z'));
        return Promise.resolve({
          created: true,
          order: Order.rehydrate({ ...order, id: 'order-1', items: [...order.items] }),
        });
      });

      await useCase.execute('u1');

      const [start] = spies.reserve.mock.calls[0] as unknown as [{ placedAt: Date; tryStartedAt: Date }];
      expect(start.placedAt.toISOString()).toBe('2026-03-03T00:00:00.000Z');
      expect(start.tryStartedAt.toISOString()).toBe('2026-03-03T00:00:01.500Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a held order as PENDING and counts it as created', async () => {
    const { useCase, spies, metrics } = build();

    const view = await useCase.execute('u1');

    expect(view).toMatchObject({ id: 'order-1', status: OrderStatus.PENDING, totalAmountMinor: 200_000 });
    expect(view.finalizeReason).toBeNull();
    // tx B froze the key with this body; nothing else writes it.
    expect(spies.markCompleted).not.toHaveBeenCalled();
    expect(metrics.recordOrderCreated).toHaveBeenCalledExactlyOnceWith(OrderStatus.PENDING);
    expect(metrics.observeOrderValue).toHaveBeenCalledExactlyOnceWith(200_000);
  });

  it('answers 409 Insufficient stock to every refusal of the Try', async () => {
    const outcomes: ReserveOutcome[] = ['OUT_OF_STOCK', 'CONTENDED', 'CONFLICT'];

    for (const outcome of outcomes) {
      const { useCase, metrics } = build({ outcome });
      const error: unknown = await useCase.execute('u1').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).message).toBe('Insufficient stock');
      expect(metrics.recordOrderCreated).not.toHaveBeenCalled();
    }
  });

  it('answers 503 when the Try could not answer in time', async () => {
    const outcomes: ReserveOutcome[] = ['TIMEOUT', 'ERROR', 'ABANDONED'];

    const statuses = await Promise.all(outcomes.map((outcome) => statusOf(build({ outcome }).useCase.execute('u1'))));

    expect(statuses).toEqual([503, 503, 503]);
  });

  it('answers 503 when the engine is unavailable, leaving the order for a retry to heal', async () => {
    const { useCase, spies } = build({ outcome: new CheckoutEngineUnavailableError() });

    expect(await statusOf(useCase.execute('u1'))).toBe(503);
    expect(spies.markCompleted).not.toHaveBeenCalled();
  });

  it('answers 409 at the in-flight cap, before any saga starts', async () => {
    const { useCase, spies } = build();
    spies.createReserving.mockRejectedValueOnce(new TooManyPendingOrdersError('u1', 3));

    const error: unknown = await useCase.execute('u1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).message).toContain('Too many pending orders');
    expect(spies.reserve).not.toHaveBeenCalled();
  });

  it('asks the saga again for an order the key left RESERVING, and freezes the key on success', async () => {
    const { useCase, spies, metrics } = build({ existing: savedOrder(OrderStatus.RESERVING, 'order-earlier') });

    const view = await useCase.execute('u1');

    expect(view).toMatchObject({ id: 'order-earlier', status: OrderStatus.PENDING });
    expect(spies.reserve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ orderId: 'order-earlier' }));
    const [start] = spies.reserve.mock.calls[0] as unknown as [{ tryStartedAt?: Date }];
    expect(start.tryStartedAt).toBeUndefined();
    expect(spies.markCompleted).toHaveBeenCalledExactlyOnceWith({
      scope: SCOPE,
      key: KEY,
      responseStatus: 201,
      responseBody: view,
      orderId: 'order-earlier',
    });
    expect(metrics.recordOrderCreated).not.toHaveBeenCalled();
  });

  it('replays an order the key already placed, without asking the saga', async () => {
    const settled = [OrderStatus.PENDING, OrderStatus.CONFIRMING, OrderStatus.PAID, OrderStatus.CANCELLED];

    for (const status of settled) {
      const { useCase, spies } = build({ existing: savedOrder(status, 'order-earlier') });

      const view = await useCase.execute('u1');

      expect(view).toMatchObject({ id: 'order-earlier', status });
      expect(spies.reserve).not.toHaveBeenCalled();
      expect(spies.markCompleted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ key: KEY, orderId: 'order-earlier', responseBody: view }),
      );
    }
  });

  it('answers 503 and caches nothing for an order that turns out REJECTED', async () => {
    const cases: Parameters<typeof build>[0][] = [
      { existing: savedOrder(OrderStatus.REJECTED) },
      { outcome: new CheckoutSagaClosedError('order-1'), reread: savedOrder(OrderStatus.REJECTED) },
    ];

    for (const opts of cases) {
      const { useCase, spies } = build(opts);

      expect(await statusOf(useCase.execute('u1'))).toBe(503);
      expect(spies.markCompleted).not.toHaveBeenCalled();
    }
  });

  it('replays the order as it now reads when its saga has already closed', async () => {
    const { useCase, spies } = build({
      existing: savedOrder(OrderStatus.RESERVING),
      outcome: new CheckoutSagaClosedError('order-1'),
      reread: savedOrder(OrderStatus.PENDING),
    });

    const view = await useCase.execute('u1');

    expect(view).toMatchObject({ id: 'order-1', status: OrderStatus.PENDING });
    expect(spies.findById).toHaveBeenCalledExactlyOnceWith('order-1');
    expect(spies.markCompleted).toHaveBeenCalledOnce();
  });

  it('lets an unexpected engine fault through', async () => {
    const boom = new Error('boom');
    const { useCase } = build({ outcome: boom });

    await expect(useCase.execute('u1')).rejects.toBe(boom);
  });

  describe('the checkout rate', () => {
    it('still returns the order the key already placed, spending nothing of the rate', async () => {
      const { useCase, spies } = build({ placedUnderKey: savedOrder(OrderStatus.PENDING, 'order-earlier') });

      await expect(useCase.execute('u1')).resolves.toMatchObject({ id: 'order-earlier' });
      expect(spies.spendRate).not.toHaveBeenCalled();
    });

    it('spends nothing of the rate on a checkout that cannot become an order', async () => {
      const hopeless: Parameters<typeof build>[0][] = [
        { lines: [] },
        { views: [] },
        { lines: [{ skuId: SKU, quantity: 1 }], views: [skuView({ unitPriceMinor: 1 })] },
        { gateMode: 'enforce', decision: 'SOLD_OUT' },
        { gateMode: 'enforce', inFlight: 3 },
        { gateMode: 'off', inFlight: 3 },
      ];

      for (const opts of hopeless) {
        const { useCase, spies } = build(opts);

        await expect(useCase.execute('u1')).rejects.toBeInstanceOf(HttpException);
        expect(spies.spendRate).not.toHaveBeenCalled();
      }
    });

    it.each(['off', 'shadow', 'enforce'] as const)(
      'spends one turn per new order with the gate %s',
      async (gateMode) => {
        const { useCase, spies } = build({ gateMode });

        await useCase.execute('u1');

        expect(spies.spendRate).toHaveBeenCalledOnce();
      },
    );
  });

  describe('through the stock gate', () => {
    it('asks nothing of the gate when it is off', async () => {
      const { useCase, spies } = build();

      await useCase.execute('u1');

      for (const spy of [spies.admit, spies.cancel, spies.mint]) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('takes a place under the id the order is then written with, and leaves it to the Try', async () => {
      const { useCase, spies, metrics } = build({ gateMode: 'enforce' });

      const view = await useCase.execute('u1');

      expect(view).toMatchObject({ id: 'minted-1', status: OrderStatus.PENDING });
      expect(spies.admit).toHaveBeenCalledExactlyOnceWith({
        orderId: 'minted-1',
        userId: 'u1',
        lines: [{ skuId: SKU, quantity: 2 }],
        userLimit: 3,
        holdMs: 15_000,
        audit: false,
      });
      expect(spies.createReserving).toHaveBeenCalledWith(expect.objectContaining({ ids: ['minted-1', 'minted-2'] }));
      expect(spies.cancel).not.toHaveBeenCalled();
      expect(metrics.recordStockGateDecision).toHaveBeenCalledExactlyOnceWith('enforce', 'admitted');
      expect(metrics.recordStockGateVerdict).toHaveBeenCalledExactlyOnceWith('enforce', 'admitted', 'held');
    });

    it('refuses with the answers a refusal already had, writing no order and starting no saga', async () => {
      const refusals: [StockGateDecision, string][] = [
        ['SOLD_OUT', 'Insufficient stock'],
        ['USER_LIMIT', 'Too many pending orders'],
      ];

      for (const [decision, message] of refusals) {
        const { useCase, spies } = build({ gateMode: 'enforce', decision });
        const error: unknown = await useCase.execute('u1').catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toContain(message);
        expect(spies.createReserving).not.toHaveBeenCalled();
        expect(spies.reserve).not.toHaveBeenCalled();
        // A refusal takes no place, and the sold-out path is the one to keep short.
        expect(spies.cancel).not.toHaveBeenCalled();
      }
    });

    it('counts a saga whose engine never answered', async () => {
      const { useCase, metrics } = build({ gateMode: 'enforce', outcome: new CheckoutEngineUnavailableError() });

      await expect(useCase.execute('u1')).rejects.toThrow();

      expect(metrics.recordStockGateVerdict).toHaveBeenCalledExactlyOnceWith('enforce', 'admitted', 'unanswered');
    });

    it('lets the checkout through when the gate has no answer', async () => {
      const { useCase } = build({ gateMode: 'enforce', decision: 'UNAVAILABLE' });

      await expect(useCase.execute('u1')).resolves.toMatchObject({ status: OrderStatus.PENDING });
    });

    it('lets a refusal through in shadow, and asks for it to be audited', async () => {
      const { useCase, spies, metrics } = build({ gateMode: 'shadow', decision: 'SOLD_OUT' });

      await expect(useCase.execute('u1')).resolves.toMatchObject({ status: OrderStatus.PENDING });

      expect(spies.admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ audit: true }));
      expect(metrics.recordStockGateVerdict).toHaveBeenCalledExactlyOnceWith('shadow', 'sold_out', 'held');
    });

    // A retry of the last unit's own order would otherwise be told it is sold out.
    it('returns the order the key already placed without asking the gate or reading the cart', async () => {
      const { useCase, spies } = build({
        gateMode: 'enforce',
        decision: 'SOLD_OUT',
        placedUnderKey: savedOrder(OrderStatus.PENDING, 'order-earlier'),
      });

      await expect(useCase.execute('u1')).resolves.toMatchObject({ id: 'order-earlier' });

      expect(spies.admit).not.toHaveBeenCalled();
      expect(spies.getLines).not.toHaveBeenCalled();
    });

    it('turns away a user at the cap before they take a place', async () => {
      const { useCase, spies } = build({ gateMode: 'enforce', inFlight: 3 });

      expect(await statusOf(useCase.execute('u1'))).toBe(409);

      expect(spies.admit).not.toHaveBeenCalled();
    });

    it('gives the place back whenever the checkout ends without a hold', async () => {
      const endings: Record<string, ReturnType<typeof build>> = {
        refused: build({ gateMode: 'enforce', outcome: 'CONTENDED' }),
        timeout: build({ gateMode: 'enforce', outcome: 'TIMEOUT' }),
        'engine down': build({ gateMode: 'enforce', outcome: new CheckoutEngineUnavailableError() }),
        // The answer was lost, but the gate may have taken the place.
        'no answer, then refused': build({
          gateMode: 'enforce',
          decision: 'UNAVAILABLE',
          outcome: 'OUT_OF_STOCK',
        }),
        'the key had placed an order': build({ gateMode: 'enforce', existing: savedOrder(OrderStatus.PENDING) }),
        'at the cap': build({ gateMode: 'enforce' }),
        'write failed': build({ gateMode: 'enforce' }),
      };
      endings['at the cap'].spies.createReserving.mockRejectedValueOnce(new TooManyPendingOrdersError('u1', 3));
      endings['write failed'].spies.createReserving.mockRejectedValueOnce(new Error('connection terminated'));

      for (const [ending, { useCase, spies }] of Object.entries(endings)) {
        await useCase.execute('u1').catch(() => undefined);
        expect(spies.cancel, ending).toHaveBeenCalledExactlyOnceWith('minted-1');
      }
    });
  });
});

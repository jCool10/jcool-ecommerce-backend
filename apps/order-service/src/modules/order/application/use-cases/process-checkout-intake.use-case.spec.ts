import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { CheckoutIntake } from '../../domain/checkout-intake';
import { Order } from '../../domain/order.entity';
import { OrderItem } from '../../domain/order-item.entity';
import { OrderStatus } from '../../domain/order-status';
import type { CheckoutStockGate } from '../checkout-stock-gate';
import type { OrderPlacer, Placement } from '../order-placer';
import type { CheckoutIntakeRepositoryPort } from '../ports/checkout-intake-repository.port';
import type { CheckoutSagaEnginePort } from '../ports/checkout-saga-engine.port';
import type { OrderRepositoryPort } from '../ports/order-repository.port';
import { CheckoutIntakeNotReadyError, ProcessCheckoutIntakeUseCase } from './process-checkout-intake.use-case';

const INTAKE_ID = 'intake-1';
const ORDER_ID = 'order-1';
const SKU = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000);

const intakeOf = (overrides: Partial<CheckoutIntake> = {}): CheckoutIntake => ({
  id: INTAKE_ID,
  userId: 'u1',
  idempotencyKey: 'key-1',
  status: 'QUEUED',
  code: null,
  orderId: ORDER_ID,
  currency: 'VND',
  lines: [{ skuId: SKU, productName: 'Widget', unitPriceMinor: 100_000, quantity: 2 }],
  createdAt: inSeconds(-10),
  expiresAt: inSeconds(65),
  leaseUntil: null,
  ...overrides,
});

const orderOf = (status: OrderStatus, finalizeReason: string | null = null): Order =>
  Order.rehydrate({
    id: ORDER_ID,
    userId: 'u1',
    status,
    currency: 'VND',
    items: [OrderItem.of(SKU, 'Widget', 100_000, 2)],
    totalAmountMinor: 200_000,
    placedAt: inSeconds(-5),
    paymentDeadlineAt: inSeconds(3600),
    finalizeReason,
  });

interface Scene {
  intake?: CheckoutIntake;
  /** What each read of the order answers, in turn; the last one repeats. */
  orders?: (Order | null)[];
  placement?: Placement;
  reachable?: boolean;
  turn?: boolean;
  waiting?: boolean;
  claimed?: boolean;
  settles?: boolean;
}

function build({
  intake = intakeOf(),
  orders = [null],
  placement = { kind: 'held', order: orderOf(OrderStatus.PENDING), outcome: 'HELD' },
  reachable = true,
  turn = true,
  waiting = true,
  claimed = true,
  settles = true,
}: Scene = {}) {
  const findOrder = vi.fn();
  orders.forEach((order, i) =>
    i < orders.length - 1 ? findOrder.mockResolvedValueOnce(order) : findOrder.mockResolvedValue(order),
  );
  const intakes = {
    find: vi.fn().mockResolvedValue(intake),
    hasQueued: vi.fn().mockResolvedValue(waiting),
    claimNext: vi.fn().mockResolvedValue(claimed ? { ...intake, status: 'PROCESSING' } : null),
    reclaim: vi.fn().mockResolvedValue(claimed ? intake : null),
    createOrder: vi.fn((_intake: CheckoutIntake, order: Order) =>
      Promise.resolve(Order.rehydrate({ ...order, id: ORDER_ID, items: [...order.items] })),
    ),
    settle: vi.fn().mockResolvedValue(settles),
    requeue: vi.fn().mockResolvedValue(true),
    release: vi.fn().mockResolvedValue(undefined),
  };
  const place = vi.fn().mockResolvedValue(placement);
  const cancel = vi.fn().mockResolvedValue(undefined);
  const takeTurn = vi.fn().mockResolvedValue(turn);
  const metrics = fakeMetricsPort();
  const useCase = new ProcessCheckoutIntakeUseCase(
    intakes as unknown as CheckoutIntakeRepositoryPort,
    { findById: findOrder } as unknown as OrderRepositoryPort,
    { isReachable: vi.fn().mockResolvedValue(reachable) } as unknown as CheckoutSagaEnginePort,
    { place } as unknown as OrderPlacer,
    { active: true, cancel } as unknown as CheckoutStockGate,
    { hasRoom: vi.fn(), spend: vi.fn(), takeTurn, recordRefusal: vi.fn() },
    { mint: (n = 1) => Promise.resolve(Array.from({ length: n }, (_, i) => `minted-${i + 1}`)) },
    metrics,
    fakeConfigService({ checkoutSaga: { paymentDeadlineSec: 3600 } }),
    fakePinoLogger(),
  );
  const run = () => (intake.status === 'PROCESSING' ? useCase.resume(INTAKE_ID) : useCase.takeNext());
  return { useCase, intakes, place, cancel, takeTurn, metrics, run };
}

describe('ProcessCheckoutIntakeUseCase', () => {
  it('takes a turn, writes the order with the prices of the queued cart, and ends PLACED', async () => {
    const { run, intakes, takeTurn, metrics, cancel } = build();

    await run();

    expect(takeTurn).toHaveBeenCalledOnce();
    const [, order] = intakes.createOrder.mock.calls[0];
    expect(order).toMatchObject({ userId: 'u1', status: 'RESERVING', totalAmountMinor: 200_000 });
    const payFor = (order.paymentDeadlineAt as Date).getTime() - Date.now();
    expect(payFor).toBeGreaterThan(3_595_000);
    expect(intakes.settle).toHaveBeenCalledExactlyOnceWith(INTAKE_ID, ORDER_ID, { status: 'PLACED', code: null });
    expect(metrics.recordCheckoutIntakeSettled).toHaveBeenCalledExactlyOnceWith('placed', expect.closeTo(10, 0));
    expect(cancel).not.toHaveBeenCalled();
  });

  it('takes no turn while nobody waits', async () => {
    const { run, intakes, takeTurn } = build({ waiting: false });

    await expect(run()).resolves.toBe(false);

    expect(takeTurn).not.toHaveBeenCalled();
    expect(intakes.claimNext).not.toHaveBeenCalled();
  });

  it('gives the place at the gate back when it expires a checkout', async () => {
    const { useCase, intakes, cancel, metrics } = build();

    await useCase.expire(intakeOf({ expiresAt: inSeconds(-1) }));

    expect(intakes.settle).toHaveBeenCalledExactlyOnceWith(INTAKE_ID, ORDER_ID, { status: 'EXPIRED', code: null });
    expect(cancel).toHaveBeenCalledExactlyOnceWith(ORDER_ID);
    expect(metrics.recordCheckoutIntakeSettled).toHaveBeenCalledWith('expired', expect.any(Number));
  });

  it('writes nothing and asks for a retry while the engine is down', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const { run, intakes, takeTurn } = build({ reachable: false });
      const ended = expect(run()).rejects.toBeInstanceOf(CheckoutIntakeNotReadyError);
      await vi.advanceTimersByTimeAsync(5_000);
      await ended;

      expect(takeTurn).not.toHaveBeenCalled();
      expect(intakes.claimNext).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for a retry when no turn came, still QUEUED', async () => {
    const { run, intakes } = build({ turn: false });

    await expect(run()).rejects.toBeInstanceOf(CheckoutIntakeNotReadyError);

    expect(intakes.claimNext).not.toHaveBeenCalled();
  });

  it.each(['QUEUED', 'PROCESSING'] as const)('stops when another worker got to the %s one first', async (status) => {
    const { run, intakes, place } = build({ claimed: false, intake: intakeOf({ status }) });

    await run();

    expect(place).not.toHaveBeenCalled();
    expect(intakes.settle).not.toHaveBeenCalled();
  });

  describe('carrying on for a dead worker', () => {
    const processing = intakeOf({ status: 'PROCESSING', leaseUntil: inSeconds(-1) });

    it('writes the order when it had not been written, on the turn already taken', async () => {
      const { run, intakes, takeTurn } = build({ intake: processing });

      await run();

      expect(takeTurn).not.toHaveBeenCalled();
      expect(intakes.createOrder).toHaveBeenCalledOnce();
    });

    it('expires instead of writing an order past the limit', async () => {
      const { run, intakes } = build({ intake: { ...processing, expiresAt: inSeconds(-1) } });

      await run();

      expect(intakes.createOrder).not.toHaveBeenCalled();
      expect(intakes.settle).toHaveBeenCalledWith(INTAKE_ID, ORDER_ID, { status: 'EXPIRED', code: null });
    });

    it('asks the saga again about an order left RESERVING, even past the limit', async () => {
      const reserving = orderOf(OrderStatus.RESERVING);
      const { run, intakes, place } = build({
        intake: { ...processing, expiresAt: inSeconds(-1) },
        orders: [reserving],
      });

      await run();

      expect(intakes.createOrder).not.toHaveBeenCalled();
      expect(place).toHaveBeenCalledExactlyOnceWith({ created: false, order: reserving });
      expect(intakes.settle).toHaveBeenCalledWith(INTAKE_ID, ORDER_ID, { status: 'PLACED', code: null });
    });

    it('ends REFUSED when the order had been rejected for its stock', async () => {
      const { run, intakes, place, cancel } = build({
        intake: processing,
        orders: [orderOf(OrderStatus.REJECTED, 'saga:try_failed')],
      });

      await run();

      expect(place).not.toHaveBeenCalled();
      expect(intakes.settle).toHaveBeenCalledWith(INTAKE_ID, ORDER_ID, { status: 'REFUSED', code: 'OUT_OF_STOCK' });
      expect(cancel).toHaveBeenCalledExactlyOnceWith(ORDER_ID);
    });
  });

  it('ends REFUSED when the Try finds no stock', async () => {
    const { run, intakes, metrics } = build({
      placement: { kind: 'refused', orderId: ORDER_ID, outcome: 'OUT_OF_STOCK' },
    });

    await run();

    expect(intakes.settle).toHaveBeenCalledWith(INTAKE_ID, ORDER_ID, { status: 'REFUSED', code: 'OUT_OF_STOCK' });
    expect(metrics.recordCheckoutIntakeSettled).toHaveBeenCalledWith('refused', expect.any(Number));
  });

  it('queues the checkout again when its Try lost to others over the same stock', async () => {
    const { run, intakes, cancel } = build({
      placement: { kind: 'refused', orderId: ORDER_ID, outcome: 'CONTENDED' },
    });

    await run();

    expect(intakes.requeue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: INTAKE_ID }), 'minted-1');
    expect(intakes.settle).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledExactlyOnceWith(ORDER_ID);
  });

  const unanswered: Placement = { kind: 'unanswered', orderId: ORDER_ID, outcome: 'TIMEOUT', reason: 'try TIMEOUT' };

  it.each(['saga:try_timeout', 'saga:abandoned'])(
    'queues the checkout again under a new order when the old one ended %s',
    async (reason) => {
      const { run, intakes, cancel, metrics } = build({
        placement: unanswered,
        orders: [null, orderOf(OrderStatus.REJECTED, reason)],
      });

      await run();

      expect(intakes.requeue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: INTAKE_ID }), 'minted-1');
      expect(intakes.settle).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledExactlyOnceWith(ORDER_ID);
      expect(metrics.recordCheckoutIntakeRequeued).toHaveBeenCalledOnce();
    },
  );

  it('expires rather than queue again past the limit', async () => {
    const { run, intakes } = build({
      intake: intakeOf({ status: 'PROCESSING', expiresAt: inSeconds(-1) }),
      orders: [orderOf(OrderStatus.REJECTED, 'saga:try_timeout')],
    });

    await run();

    expect(intakes.requeue).not.toHaveBeenCalled();
    expect(intakes.settle).toHaveBeenCalledWith(INTAKE_ID, ORDER_ID, { status: 'EXPIRED', code: null });
  });

  it('gives the lease up and asks for a retry while the order is still undecided', async () => {
    const { run, intakes } = build({ placement: unanswered, orders: [null, orderOf(OrderStatus.RESERVING)] });

    await expect(run()).rejects.toBeInstanceOf(CheckoutIntakeNotReadyError);

    expect(intakes.release).toHaveBeenCalledExactlyOnceWith(INTAKE_ID, ORDER_ID);
    expect(intakes.settle).not.toHaveBeenCalled();
  });

  it('asks for a retry when the end could not be written and the checkout is still open', async () => {
    const { run, metrics } = build({ settles: false });

    await expect(run()).rejects.toBeInstanceOf(CheckoutIntakeNotReadyError);

    expect(metrics.recordCheckoutIntakeSettled).not.toHaveBeenCalled();
  });
});

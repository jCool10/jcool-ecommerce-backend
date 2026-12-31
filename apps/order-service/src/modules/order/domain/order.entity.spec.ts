import { describe, expect, it } from 'vitest';
import { DomainError } from '@jcool/kernel';
import { MAX_QUANTITY_PER_ORDER_LINE } from '../order.constants';
import { Order } from './order.entity';
import { OrderItem } from './order-item.entity';
import { OrderStatus } from './order-status';
import { OrderTransitionError } from './order-state-machine';
import { OrderPaidEvent } from './events/order-paid.event';
import { OrderPlacedEvent } from './events/order-placed.event';
import { OrderFailedEvent } from './events/order-failed.event';
import { OrderExpiredEvent } from './events/order-expired.event';
import { OrderCancelledEvent } from './events/order-cancelled.event';
import { OrderRefundedEvent } from './events/order-refunded.event';

const line = (unitPriceMinor: number, quantity: number, skuId = 'sku-a', name = 'Widget'): OrderItem =>
  OrderItem.of(skuId, name, unitPriceMinor, quantity);

const pendingOrder = (status: OrderStatus = OrderStatus.PENDING): Order =>
  Order.rehydrate({
    id: 'order-1',
    userId: 'u',
    status,
    currency: 'VND',
    items: [line(100_000, 1)],
    totalAmountMinor: 100_000,
    placedAt: new Date('2026-01-01T00:00:00.000Z'),
  });

describe('Order entity', () => {
  it('create() builds a DRAFT order with no id or placedAt and a normalized currency', () => {
    const order = Order.create('user-1', 'vnd', [line(100_000, 2)]);

    expect(order.status).toBe(OrderStatus.DRAFT);
    expect(order.currency).toBe('VND');
    expect(order.id).toBeNull();
    expect(order.placedAt).toBeNull();
  });

  it('total() sums unit price times quantity over the snapshot lines', () => {
    const order = Order.create('u', 'VND', [line(199_000, 2, 'a'), line(50_000, 1, 'b')]);

    expect(order.total().amountMinor).toBe(448_000);
  });

  it('create() rejects an empty item list', () => {
    expect(() => Order.create('u', 'VND', [])).toThrow(DomainError);
  });

  it('create() accepts a line at the per-order-line cap and rejects one past it', () => {
    expect(Order.create('u', 'VND', [line(1_000, MAX_QUANTITY_PER_ORDER_LINE)]).items).toHaveLength(1);
    expect(() => Order.create('u', 'VND', [line(1_000, MAX_QUANTITY_PER_ORDER_LINE + 1)])).toThrow(DomainError);
  });

  it('rehydrate() keeps a line above the cap, so orders placed before it stay readable', () => {
    const order = Order.rehydrate({
      id: 'order-1',
      userId: 'u',
      status: OrderStatus.PENDING,
      currency: 'VND',
      items: [line(1_000, MAX_QUANTITY_PER_ORDER_LINE + 1)],
      totalAmountMinor: 1_000 * (MAX_QUANTITY_PER_ORDER_LINE + 1),
      placedAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    expect(order.items[0].quantity).toBe(MAX_QUANTITY_PER_ORDER_LINE + 1);
  });

  describe('finalize()', () => {
    const now = new Date('2026-02-02T00:00:00.000Z');

    it('moves a confirming order to PAID and stamps the settlement, leaving the original untouched', () => {
      const confirming = pendingOrder(OrderStatus.CONFIRMING);

      const paid = confirming.finalize(OrderStatus.PAID, { now, reason: 'saga:captured', paymentRef: 'pay_123' });

      expect(paid.status).toBe(OrderStatus.PAID);
      expect(paid.isTerminal()).toBe(false);
      expect(paid.finalizedAt).toBe(now);
      expect(paid.finalizeReason).toBe('saga:captured');
      expect(paid.paymentRef).toBe('pay_123');
      expect(confirming.status).toBe(OrderStatus.CONFIRMING);
      expect(confirming.isTerminal()).toBe(false);
      expect(confirming.finalizedAt).toBeNull();
    });

    it('throws OrderTransitionError for an outcome the current status cannot reach', () => {
      expect(() => pendingOrder(OrderStatus.DRAFT).finalize(OrderStatus.PAID, { now })).toThrow(OrderTransitionError);
      expect(() => pendingOrder().finalize(OrderStatus.PAID, { now })).toThrow(OrderTransitionError);
      expect(() => pendingOrder(OrderStatus.PAID).finalize(OrderStatus.FAILED, { now })).toThrow(OrderTransitionError);
    });
  });

  describe('saga transitions', () => {
    const placedAt = new Date('2026-03-03T00:00:00.000Z');
    const deadline = new Date('2026-03-03T01:00:00.000Z');
    const reserving = (): Order =>
      Order.rehydrate({
        id: 'order-1',
        userId: 'u',
        status: OrderStatus.RESERVING,
        currency: 'VND',
        items: [line(100_000, 1)],
        totalAmountMinor: 100_000,
        placedAt,
        paymentDeadlineAt: deadline,
      });

    it('reserve() moves a draft to RESERVING with placedAt and the payment deadline', () => {
      const draft = Order.create('u', 'VND', [line(100_000, 1)]);

      const order = draft.reserve(placedAt, deadline);

      expect(order).toMatchObject({ status: OrderStatus.RESERVING, placedAt, paymentDeadlineAt: deadline });
      expect(draft.status).toBe(OrderStatus.DRAFT);
      expect(draft.paymentDeadlineAt).toBeNull();
    });

    it('confirmPlaced() moves RESERVING to PENDING and can then produce the placed event', () => {
      const pending = reserving().confirmPlaced();

      expect(pending).toMatchObject({ status: OrderStatus.PENDING, placedAt, paymentDeadlineAt: deadline });
      expect(pending.toPlacedEvent()).toEqual(new OrderPlacedEvent('order-1', 'u', 100_000, 'VND', placedAt));
    });

    it('reject() settles a RESERVING order without an event', () => {
      const now = new Date('2026-03-03T00:00:03.000Z');

      const rejected = reserving().reject('saga:try_failed', now);

      expect(rejected).toMatchObject({
        status: OrderStatus.REJECTED,
        finalizedAt: now,
        finalizeReason: 'saga:try_failed',
      });
      expect(rejected.isTerminal()).toBe(true);
      expect(() => rejected.toFinalizedEvent()).toThrow(DomainError);
    });

    it('beginConfirming() moves PENDING to CONFIRMING, and finalize() settles it', () => {
      const now = new Date('2026-03-03T00:10:00.000Z');
      const confirming = reserving().confirmPlaced().beginConfirming();

      expect(confirming.status).toBe(OrderStatus.CONFIRMING);
      expect(confirming.finalizedAt).toBeNull();
      expect(confirming.finalize(OrderStatus.PAID, { now, paymentRef: 'pay_9' })).toMatchObject({
        status: OrderStatus.PAID,
        paymentRef: 'pay_9',
        paymentDeadlineAt: deadline,
      });
      expect(confirming.finalize(OrderStatus.FAILED, { now }).status).toBe(OrderStatus.FAILED);
      expect(() => confirming.finalize(OrderStatus.CANCELLED, { now })).toThrow(OrderTransitionError);
    });

    it('refuses each saga step from the wrong source', () => {
      const now = new Date('2026-03-03T00:10:00.000Z');

      expect(() => pendingOrder().reserve(placedAt, deadline)).toThrow(OrderTransitionError);
      expect(() => pendingOrder().confirmPlaced()).toThrow(OrderTransitionError);
      expect(() => pendingOrder().reject('saga:try_failed', now)).toThrow(OrderTransitionError);
      expect(() => reserving().beginConfirming()).toThrow(OrderTransitionError);
      expect(() => reserving().finalize(OrderStatus.PAID, { now })).toThrow(OrderTransitionError);
    });

    it('rehydrate() reads the payment deadline and defaults it to null', () => {
      expect(reserving().paymentDeadlineAt).toBe(deadline);
      expect(pendingOrder().paymentDeadlineAt).toBeNull();
    });
  });

  describe('refund transitions', () => {
    const paidAt = new Date('2026-04-04T00:00:00.000Z');
    const refundedAt = new Date('2026-04-05T00:00:00.000Z');
    const paid = (): Order =>
      Order.rehydrate({
        id: 'order-1',
        userId: 'u',
        status: OrderStatus.PAID,
        currency: 'VND',
        items: [line(100_000, 1)],
        totalAmountMinor: 100_000,
        placedAt: new Date('2026-04-03T23:00:00.000Z'),
        finalizedAt: paidAt,
        finalizeReason: 'saga:captured',
        paymentRef: 'pay_7',
      });

    it('beginRefund() moves PAID to REFUNDING and keeps the settlement it was paid with', () => {
      const refunding = paid().beginRefund();

      expect(refunding).toMatchObject({
        status: OrderStatus.REFUNDING,
        finalizedAt: paidAt,
        finalizeReason: 'saga:captured',
        paymentRef: 'pay_7',
      });
      expect(refunding.isTerminal()).toBe(false);
    });

    it('abandonRefund() puts a refunding order back to PAID unchanged', () => {
      expect(paid().beginRefund().abandonRefund()).toMatchObject({
        status: OrderStatus.PAID,
        finalizedAt: paidAt,
        finalizeReason: 'saga:captured',
      });
    });

    it('completeRefund() settles REFUNDED, restamped with the refund', () => {
      const refunded = paid().beginRefund().completeRefund(refundedAt);

      expect(refunded).toMatchObject({
        status: OrderStatus.REFUNDED,
        finalizedAt: refundedAt,
        finalizeReason: 'admin:refund',
        paymentRef: 'pay_7',
      });
      expect(refunded.isTerminal()).toBe(true);
    });

    it('refuses each refund step from the wrong source', () => {
      expect(() => pendingOrder().beginRefund()).toThrow(OrderTransitionError);
      expect(() => pendingOrder(OrderStatus.CONFIRMING).beginRefund()).toThrow(OrderTransitionError);
      expect(() => paid().abandonRefund()).toThrow(OrderTransitionError);
      expect(() => paid().completeRefund(refundedAt)).toThrow(OrderTransitionError);
      expect(() => paid().beginRefund().completeRefund(refundedAt).beginRefund()).toThrow(OrderTransitionError);
    });

    it('toRefundedEvent() names the money returned, the payment and the admin who asked', () => {
      const event = paid()
        .beginRefund()
        .completeRefund(refundedAt)
        .toRefundedEvent('01a2ba95-d0b7-7450-b3d4-8a7aea122404');

      expect(event).toBeInstanceOf(OrderRefundedEvent);
      expect(event).toEqual(
        new OrderRefundedEvent(
          'order-1',
          'u',
          100_000,
          'VND',
          'pay_7',
          '01a2ba95-d0b7-7450-b3d4-8a7aea122404',
          'admin:refund',
          refundedAt,
        ),
      );
      expect(event.eventName).toBe('order.refunded');
    });

    it('toRefundedEvent() refuses an order that is not refunded', () => {
      expect(() => paid().toRefundedEvent('01a2ba95-d0b7-7450-b3d4-8a7aea122404')).toThrow(DomainError);
      expect(() => paid().beginRefund().toRefundedEvent('01a2ba95-d0b7-7450-b3d4-8a7aea122404')).toThrow(DomainError);
    });

    it('has no finalization event for a refund status', () => {
      expect(() => paid().beginRefund().completeRefund(refundedAt).toFinalizedEvent()).toThrow(DomainError);
    });
  });

  describe('toFinalizedEvent()', () => {
    const now = new Date('2026-02-02T00:00:00.000Z');

    it('produces the event matching the terminal outcome', () => {
      const confirming = pendingOrder(OrderStatus.CONFIRMING);
      const paid = confirming.finalize(OrderStatus.PAID, { now, paymentRef: 'pay_1' }).toFinalizedEvent();
      expect(paid).toBeInstanceOf(OrderPaidEvent);
      expect(paid).toMatchObject({
        eventName: 'order.paid',
        aggregateId: 'order-1',
        paymentRef: 'pay_1',
        occurredAt: now,
      });

      const failed = confirming.finalize(OrderStatus.FAILED, { now }).toFinalizedEvent();
      expect(failed).toBeInstanceOf(OrderFailedEvent);
      expect(failed).toMatchObject({ reason: null });
      expect(pendingOrder().finalize(OrderStatus.EXPIRED, { now }).toFinalizedEvent()).toBeInstanceOf(
        OrderExpiredEvent,
      );

      const cancelled = pendingOrder().finalize(OrderStatus.CANCELLED, { now, reason: 'user:cancelled' });
      expect(cancelled.toFinalizedEvent()).toBeInstanceOf(OrderCancelledEvent);
      expect(cancelled.toFinalizedEvent()).toMatchObject({
        eventName: 'order.cancelled',
        aggregateId: 'order-1',
        reason: 'user:cancelled',
        occurredAt: now,
      });
    });

    it('throws for an order that has not been finalized', () => {
      expect(() => pendingOrder().toFinalizedEvent()).toThrow(DomainError);
    });
  });
});

import { Order } from './order.entity';
import { OrderItem } from './order-item.entity';

export const CHECKOUT_INTAKE_STATUSES = ['QUEUED', 'PROCESSING', 'PLACED', 'REFUSED', 'EXPIRED'] as const;
export type CheckoutIntakeStatus = (typeof CHECKOUT_INTAKE_STATUSES)[number];

/** Still owed an answer; the other statuses are final. */
export const OPEN_INTAKE_STATUSES = ['QUEUED', 'PROCESSING'] as const satisfies readonly CheckoutIntakeStatus[];

/** Why a checkout was REFUSED, for the buyer's client to act on. */
export const INTAKE_OUT_OF_STOCK = 'OUT_OF_STOCK';

/** One order line as it read when the checkout was queued. */
export interface CheckoutIntakeLine {
  skuId: string;
  productName: string;
  unitPriceMinor: number;
  quantity: number;
}

/** A checkout accepted into the queue. Its row, not the queue's message, says where it stands. */
export interface CheckoutIntake {
  id: string;
  userId: string;
  idempotencyKey: string;
  status: CheckoutIntakeStatus;
  code: string | null;
  /** The order this checkout will be written as, or was. Changes when an attempt ended without an answer. */
  orderId: string;
  currency: string;
  lines: CheckoutIntakeLine[];
  createdAt: Date;
  /** No order is written for it after this. */
  expiresAt: Date;
  /** While PROCESSING: when the worker on it is taken for dead. */
  leaseUntil: Date | null;
}

export const isOpen = ({ status }: CheckoutIntake): boolean => status === 'QUEUED' || status === 'PROCESSING';

export const toIntakeLines = ({ items }: Order): CheckoutIntakeLine[] =>
  items.map(({ skuId, productName, unitPriceMinor, quantity }) => ({ skuId, productName, unitPriceMinor, quantity }));

export const toDraftOrder = ({ userId, currency, lines }: CheckoutIntake): Order =>
  Order.create(
    userId,
    currency,
    lines.map(({ skuId, productName, unitPriceMinor, quantity }) =>
      OrderItem.of(skuId, productName, unitPriceMinor, quantity),
    ),
  );

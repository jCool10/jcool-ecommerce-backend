import {
  ORDER_EVENTS_CONSUMER,
  ORDER_EVENTS_DLQ,
  ORDER_EVENTS_QUEUE,
  orderEventsJobOptions,
} from '@jcool/internal-contracts/queues/order-events';
import type { EventRoutes, QueueDefinition, QueueSpec } from '@jcool/messaging';
import { CHECKOUT_REQUESTED_EVENT } from '../../modules/order/application/checkout-intake-outbox.mapper';
import {
  ORDER_CANCELLED_EVENT,
  ORDER_EXPIRED_EVENT,
  ORDER_FAILED_EVENT,
  ORDER_PAID_EVENT,
  ORDER_PLACED_EVENT,
  ORDER_REFUNDED_EVENT,
} from '../../modules/order/application/order-outbox.mapper';

export const ORDER_EVENTS: QueueSpec = {
  name: ORDER_EVENTS_QUEUE,
  dlq: ORDER_EVENTS_DLQ,
  jobOptionsFor: orderEventsJobOptions,
};

export const CHECKOUT_INTAKE_QUEUE = 'checkout-intake';

/**
 * A queue of its own, so waiting checkouts never hold up a payment or a mail. The retries are short and even
 * and together outlast the longest life of a queued checkout; what is left after that, the recovery sweep ends.
 */
export const CHECKOUT_INTAKE: QueueSpec = {
  name: CHECKOUT_INTAKE_QUEUE,
  dlq: 'checkout-intake-dlq',
  jobOptionsFor: () => ({ attempts: 60, backoff: { type: 'fixed', delay: 2_000 } }),
};

/** What this service's outbox publishes; payment.authorized arrives on order-events from the payment-service. */
export const ORDER_EVENT_ROUTES: EventRoutes = {
  [CHECKOUT_REQUESTED_EVENT]: CHECKOUT_INTAKE,
  [ORDER_PLACED_EVENT]: ORDER_EVENTS,
  [ORDER_PAID_EVENT]: ORDER_EVENTS,
  [ORDER_FAILED_EVENT]: ORDER_EVENTS,
  [ORDER_EXPIRED_EVENT]: ORDER_EVENTS,
  [ORDER_CANCELLED_EVENT]: ORDER_EVENTS,
  [ORDER_REFUNDED_EVENT]: ORDER_EVENTS,
};

export type OrderConsumedQueue = Omit<QueueDefinition, 'dispatcher'>;

/** Without the dispatcher, so the replay CLI can pick one without loading the Nest graph. */
export const ORDER_CONSUMED_QUEUES: readonly OrderConsumedQueue[] = [
  { ...ORDER_EVENTS, consumer: ORDER_EVENTS_CONSUMER },
  { ...CHECKOUT_INTAKE, consumer: 'checkout-intake', concurrencyKey: 'checkoutIntake.concurrency' },
];

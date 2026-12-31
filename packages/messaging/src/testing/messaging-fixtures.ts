import type { QueueSpec } from '../queue/queue-definition';

export { RecordingIdGenerator, sampleId } from '@jcool/testing/entity-ids';

/** Two queues shaped like the api's: long-ladder events on each, everything else on the defaults. */
export const ORDERS: QueueSpec = {
  name: 'orders',
  dlq: 'orders-dlq',
  jobOptionsFor: (eventType, attempts) =>
    eventType === 'order.paid' || eventType === 'payment.authorized'
      ? { attempts, backoff: { type: 'order-paid' } }
      : {},
};

export const CATALOG: QueueSpec = {
  name: 'catalog',
  dlq: 'catalog-dlq',
  jobOptionsFor: (eventType, attempts) =>
    eventType.startsWith('catalog.') ? { attempts, backoff: { type: 'order-paid' } } : {},
};

export const ROUTES = {
  'order.placed': ORDERS,
  'order.paid': ORDERS,
  'payment.authorized': ORDERS,
  'catalog.product.changed': CATALOG,
};

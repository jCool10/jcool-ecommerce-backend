import type { OutboxRecord } from '@jcool/messaging/outbox-port';
import type { CheckoutIntake } from '../domain/checkout-intake';

export const CHECKOUT_REQUESTED_EVENT = 'checkout.requested';

/** Only a prompt to work on the row: everything the worker needs, it reads there. */
export const toCheckoutRequestedOutboxRecord = ({ id }: CheckoutIntake): OutboxRecord => ({
  aggregateType: 'CheckoutIntake',
  aggregateId: id,
  eventType: CHECKOUT_REQUESTED_EVENT,
  payload: { intakeId: id },
});

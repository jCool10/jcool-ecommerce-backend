import { describe, expect, it } from 'vitest';
import { keepEventFacts } from './keep-event-facts';
import { readCheckoutSession } from './read-checkout-session';

const session = {
  id: 'cs_1',
  object: 'checkout.session',
  payment_intent: 'pi_1',
  payment_status: 'paid',
  status: 'complete',
  amount_total: 150_000,
  currency: 'vnd',
};

describe('keepEventFacts', () => {
  it('drops everything about the buyer and keeps what the handlers read', () => {
    const payload = {
      id: 'evt_1',
      type: 'checkout.session.completed',
      created: 1_766_000_000,
      request: { idempotency_key: 'canary' },
      data: {
        object: {
          ...session,
          customer_email: 'canary@example.com',
          customer_details: {
            email: 'canary@example.com',
            name: 'canary',
            phone: 'canary',
            address: { line1: 'canary' },
          },
          shipping_details: { name: 'canary' },
          metadata: { note: 'canary' },
          url: 'https://checkout.stripe.com/canary',
        },
        previous_attributes: { customer_email: 'canary@example.com' },
      },
    };

    const kept = keepEventFacts(payload);

    expect(kept).toEqual({
      id: 'evt_1',
      type: 'checkout.session.completed',
      created: 1_766_000_000,
      data: { object: session },
    });
    expect(readCheckoutSession(kept)).toEqual(readCheckoutSession(payload));
  });

  it('drops a kept field that arrives as an expanded object', () => {
    const payload = { data: { object: { id: 'cs_1', payment_intent: { id: 'pi_1', receipt_email: 'canary' } } } };

    expect(keepEventFacts(payload)).toEqual({ data: { object: { id: 'cs_1' } } });
  });

  it.each([undefined, null, 'text', {}, { data: null }, { data: { object: 7 } }])('accepts %j', (payload) => {
    expect(keepEventFacts(payload)).toEqual({ data: { object: {} } });
  });
});

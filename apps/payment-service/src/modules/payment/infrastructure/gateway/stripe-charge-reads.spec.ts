import { describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { PaymentGatewayError } from '../../application/ports/payment-gateway.port';
import { StripeChargeReads, type StripeDisputes } from './stripe-charge-reads';

const BOUNDED = { timeout: 10_000, maxNetworkRetries: 0 };

const page = (data: unknown[], hasMore = false) => Promise.resolve({ object: 'list', data, has_more: hasMore });
const dispute = (overrides: Record<string, unknown> = {}) => ({
  id: 'du_1',
  object: 'dispute',
  amount: 150_000,
  currency: 'vnd',
  status: 'needs_response',
  payment_intent: 'pi_1',
  evidence: { customer_name: 'someone' },
  ...overrides,
});
const down = () =>
  Promise.reject(Stripe.errors.StripeError.generate({ statusCode: 500, type: 'api_error', message: 'stripe is down' }));

function build(answers: { refunds?: () => unknown; disputes?: () => unknown; retrieve?: () => unknown } = {}) {
  const listRefunds = vi.fn(answers.refunds ?? (() => page([])));
  const listDisputes = vi.fn(answers.disputes ?? (() => page([])));
  const retrieve = vi.fn(answers.retrieve ?? (() => Promise.resolve(dispute())));
  const reads = new StripeChargeReads(
    { list: listRefunds } as unknown as Pick<Stripe['refunds'], 'list'>,
    { list: listDisputes, retrieve } as unknown as StripeDisputes,
    BOUNDED,
  );
  return { reads, listRefunds, listDisputes, retrieve };
}

describe('StripeChargeReads', () => {
  it('reads every refund and dispute of the intent, keeping only what decides the money', async () => {
    const { reads, listRefunds, listDisputes } = build({
      refunds: () => page([{ id: 're_1', status: 'succeeded', amount: 50_000, metadata: { order_id: '1' } }]),
      disputes: () => page([dispute({ payment_intent: { id: 'pi_1' }, status: 'lost', amount: 100_000 })]),
    });

    await expect(reads.charge('pi_1')).resolves.toEqual({
      refunds: [{ status: 'succeeded', amountMinor: 50_000 }],
      disputes: [{ disputeId: 'du_1', intentId: 'pi_1', status: 'lost', amountMinor: 100_000, currency: 'vnd' }],
    });
    expect(listRefunds).toHaveBeenCalledWith({ payment_intent: 'pi_1', limit: 100 }, BOUNDED);
    expect(listDisputes).toHaveBeenCalledWith({ payment_intent: 'pi_1', limit: 100 }, BOUNDED);
  });

  it.each(['refunds', 'disputes'] as const)('refuses to total a charge whose %s do not fit one page', async (list) => {
    const { reads } = build({ [list]: () => page([], true) });

    await expect(reads.charge('pi_1')).rejects.toBeInstanceOf(PaymentGatewayError);
  });

  it.each(['refunds', 'disputes'] as const)('reports a charge as unread when Stripe fails its %s', async (list) => {
    const { reads } = build({ [list]: down });

    await expect(reads.charge('pi_1')).rejects.toBeInstanceOf(PaymentGatewayError);
  });

  it('reads one dispute back, with or without an intent', async () => {
    const { reads, retrieve } = build({ retrieve: () => Promise.resolve(dispute({ payment_intent: null })) });

    await expect(reads.dispute('du_1')).resolves.toEqual({
      disputeId: 'du_1',
      intentId: null,
      status: 'needs_response',
      amountMinor: 150_000,
      currency: 'vnd',
    });
    expect(retrieve).toHaveBeenCalledWith('du_1', undefined, BOUNDED);
  });

  it('reports a dispute Stripe cannot answer for as a gateway fault', async () => {
    await expect(build({ retrieve: down }).reads.dispute('du_1')).rejects.toBeInstanceOf(PaymentGatewayError);
  });
});

import { v7 as uuidv7 } from 'uuid';
import { vi } from 'vitest';
import type { PaymentGatewayPort } from '../application/ports/payment-gateway.port';
import { FakeStripeDisputes } from './fake-stripe-disputes';
import { FakeStripeRefunds, type FakeCharge } from './fake-stripe-refunds';
import { fakePaymentGateway } from './payment-port.doubles';

/**
 * Captured charges and Stripe's refunds of them behind the gateway port, so the refund use-case specs
 * drive the refund model the e2e fake gateway uses without importing an adapter.
 */
export function fakeRefundGateway() {
  const charges = new Map<string, FakeCharge>();
  const disputes = new FakeStripeDisputes((intentId) => charges.get(intentId));
  const refunds = new FakeStripeRefunds(
    (intentId) => charges.get(intentId),
    (intentId) => disputes.isOpen(intentId),
  );
  const refundIntent = vi.fn<PaymentGatewayPort['refundIntent']>((input, key) => refunds.create(input, key));
  const retrieveRefund = vi.fn<PaymentGatewayPort['retrieveRefund']>((refundId) => refunds.retrieve(refundId));
  const retrieveDispute = vi.fn<PaymentGatewayPort['retrieveDispute']>((disputeId) =>
    Promise.resolve(disputes.retrieve(disputeId)),
  );
  const readCharge = vi.fn<PaymentGatewayPort['readCharge']>((intentId) =>
    Promise.resolve({ refunds: refunds.of(intentId), disputes: disputes.of(intentId) }),
  );
  return {
    port: fakePaymentGateway({ refundIntent, retrieveRefund, retrieveDispute, readCharge }),
    refunds,
    disputes,
    refundIntent,
    retrieveRefund,
    retrieveDispute,
    readCharge,
    /** A charge Stripe captured in full; returns its PaymentIntent id. */
    capture(charge: { amountMinor: number; currency: string }): string {
      const intentId = `pi_fake_${uuidv7().replace(/-/g, '')}`;
      charges.set(intentId, {
        captured: true,
        amountMinor: charge.amountMinor,
        currency: charge.currency.toLowerCase(),
      });
      return intentId;
    },
  };
}

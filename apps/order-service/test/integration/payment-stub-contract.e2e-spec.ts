import { beforeAll, beforeEach, describe, it } from 'vitest';
import {
  PAYMENT_CONTRACT_CASES,
  type PaymentContractDriver,
  paymentHttpContractDriver,
  runPaymentContractCase,
} from '@jcool/internal-contracts/testing';
import { testId } from '@jcool/testing/entity-ids';
import { type PaymentServiceStub, paymentServiceStub } from '../setup/payment-service-stub';

// The same table the real payment-service passes, so a saga suite green on the stub is green on it.
describe('Payment-service stub against the shared contract', () => {
  let stub: PaymentServiceStub;
  let driver: PaymentContractDriver;

  beforeAll(async () => {
    stub = await paymentServiceStub();
    driver = paymentHttpContractDriver({
      baseUrl: stub.url,
      token: process.env.PAYMENT_SERVICE_TOKEN ?? '',
      newId: testId,
      sessionFloorMs: stub.sessionFloorMs,
      authorize: async (orderId) => {
        await stub.authorize(orderId);
      },
      stripeRefusesSession: (orderId) => Promise.resolve(stub.stripeRefusesSession(orderId)),
      // Per route on the stub, which is enough: a case drives one order at a time.
      stripeFailsCapture: () => {
        stub.providerDown('capture');
        return Promise.resolve();
      },
      stripeRefundPending: (orderId) => Promise.resolve(stub.stripeRefundPending(orderId)),
      stripeFailsRefund: (orderId) => Promise.resolve(stub.stripeFailsRefund(orderId)),
      refundOutOfBand: (orderId) => Promise.resolve(stub.refundOutOfBand(orderId)),
      bankDisputes: (orderId) => Promise.resolve(stub.bankDisputes(orderId)),
      bankReturnsCharge: (orderId) => Promise.resolve(stub.bankReturnsCharge(orderId)),
    });
  });
  beforeEach(() => stub.reset());

  it.each(PAYMENT_CONTRACT_CASES)('$name', (contractCase) => runPaymentContractCase(driver, contractCase));
});

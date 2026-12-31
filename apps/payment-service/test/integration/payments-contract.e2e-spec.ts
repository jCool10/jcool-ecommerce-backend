import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Pool } from 'pg';
import { beforeAll, describe, it } from 'vitest';
import {
  PAYMENT_CONTRACT_CASES,
  type PaymentContractDriver,
  paymentHttpContractDriver,
  runPaymentContractCase,
} from '@jcool/internal-contracts/testing';
import type { FakeSignerGatewayAdapter } from '../../src/modules/payment/infrastructure/gateway/fake-signer-gateway.adapter';
import { E2E_CALLER_TOKEN } from '../setup/e2e-env';
import { authorizeSession, readPayment } from '../setup/fixtures/payment.fixture';
import { closeAppAfterAll, createTestAppWithFakeGateway, resetDatabaseBeforeEach } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';

const WEBHOOK_SECRET = 'whsec_e2e_payments_contract_0001';

// The table the api's stub of this service must pass too.
describe('Payment contract over the internal API (fake Stripe)', () => {
  let app: INestApplication;
  let pool: Pool;
  let gateway: FakeSignerGatewayAdapter;
  let driver: PaymentContractDriver;

  beforeAll(async () => {
    ({ app, pool, gateway } = await createTestAppWithFakeGateway(WEBHOOK_SECRET));
    const config = app.get(ConfigService);
    driver = paymentHttpContractDriver({
      baseUrl: await app.getUrl(),
      token: E2E_CALLER_TOKEN,
      newId: testId,
      sessionFloorMs:
        (config.getOrThrow<number>('payment.sessionMinTtlSec') +
          config.getOrThrow<number>('payment.sessionExpiryMarginSec')) *
        1_000,
      authorize: async (orderId) => {
        const { providerSessionId } = await readPayment(app, orderId);
        await authorizeSession(app, providerSessionId, orderId);
      },
      stripeRefusesSession: (orderId) => Promise.resolve(gateway.refuseSession(orderId)),
      stripeFailsCapture: async (orderId) => gateway.failCapture(await intentOf(orderId), 'timeout'),
      stripeRefundPending: async (orderId) => gateway.failRefund(await intentOf(orderId), 'refund_pending'),
      stripeFailsRefund: async (orderId) => gateway.failRefund(await intentOf(orderId), 'refund_fails'),
      refundOutOfBand: async (orderId) => {
        gateway.outOfBandRefund(await intentOf(orderId));
      },
      bankDisputes: async (orderId) => {
        disputes.set(orderId, gateway.openDispute(await intentOf(orderId)));
      },
      bankReturnsCharge: (orderId) => Promise.resolve(gateway.moveDispute(disputes.get(orderId) as string, 'lost')),
    });
  });
  const disputes = new Map<string, string>();

  async function intentOf(orderId: string): Promise<string> {
    const { providerIntentId } = await readPayment(app, orderId);
    if (!providerIntentId) throw new Error(`order ${orderId} has no intent yet`);
    return providerIntentId;
  }
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  it.each(PAYMENT_CONTRACT_CASES)('$name', (contractCase) => runPaymentContractCase(driver, contractCase));
});

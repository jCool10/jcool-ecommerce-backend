import { vi } from 'vitest';
import type { PaymentGatewayPort } from '../application/ports/payment-gateway.port';
import type { PaymentOrderRepositoryPort } from '../application/ports/payment-order-repository.port';
import type { PaymentRepositoryPort } from '../application/ports/payment-repository.port';
import type { WebhookEventRepositoryPort } from '../application/ports/webhook-event-repository.port';
import { WebhookEvent } from '../domain/webhook-event.entity';

/**
 * Whole-port doubles for Payment's outbound seams. They live here rather than in
 * `@jcool/testing` because they name this context's ports, and a shared package may not import a context.
 *
 * Every method is present so the spec passes a real port instead of casting a one-method literal,
 * a cast that keeps compiling once the use case starts calling a second method, then fails at
 * runtime with "not a function" inside whichever test happens to reach it first.
 */
export function fakePaymentRepository(overrides: Partial<PaymentRepositoryPort> = {}): PaymentRepositoryPort {
  return {
    create: vi.fn(),
    findByOrderId: vi.fn(),
    findByProviderSessionId: vi.fn(),
    findSucceededByOrderId: vi.fn(),
    findByProviderIntentId: vi.fn(),
    updateStatus: vi.fn(),
    findActiveByOrderIdForUpdate: vi.fn(),
    findStaleTcc: vi.fn(),
    bumpUpdatedAt: vi.fn(),
    incrementKeyGen: vi.fn(),
    findChargesToReread: vi.fn(),
    recordDisputeStage: vi.fn(),
    ...overrides,
  };
}

export function fakePaymentGateway(overrides: Partial<PaymentGatewayPort> = {}): PaymentGatewayPort {
  return {
    provider: 'stripe',
    createSession: vi.fn(),
    verifyAndParseEvent: vi.fn(),
    getPaymentStatus: vi.fn(),
    retrieveSession: vi.fn(),
    expireSession: vi.fn(),
    retrieveAuthorization: vi.fn(),
    captureIntent: vi.fn(),
    voidIntent: vi.fn(),
    refundIntent: vi.fn(),
    retrieveRefund: vi.fn(),
    retrieveDispute: vi.fn(),
    readCharge: vi.fn(),
    ...overrides,
  };
}

/** Remembers the provider event ids it saw, so a second delivery reads as a duplicate. */
export function fakeWebhookEventRepository() {
  const seen = new Set<string>();
  return {
    insertIfNew: vi.fn<WebhookEventRepositoryPort['insertIfNew']>((input) => {
      const inserted = !seen.has(input.providerEventId);
      seen.add(input.providerEventId);
      const row = WebhookEvent.rehydrate({
        id: `log_${input.providerEventId}`,
        provider: input.provider,
        providerEventId: input.providerEventId,
        type: input.type,
        payload: input.payload,
        status: 'RECEIVED',
        receivedAt: new Date(),
        processedAt: null,
      });
      return Promise.resolve({ inserted, event: row });
    }),
    markProcessed: vi.fn<WebhookEventRepositoryPort['markProcessed']>().mockResolvedValue(undefined),
    markSkipped: vi.fn<WebhookEventRepositoryPort['markSkipped']>().mockResolvedValue(undefined),
    deleteReceivedBefore: vi.fn<WebhookEventRepositoryPort['deleteReceivedBefore']>(),
  };
}

export function fakePaymentOrderRepository(
  overrides: Partial<PaymentOrderRepositoryPort> = {},
): PaymentOrderRepositoryPort {
  return {
    insertOpen: vi.fn(),
    insertFenced: vi.fn(),
    findForUpdate: vi.fn(),
    find: vi.fn(),
    update: vi.fn(),
    findParticipantStatuses: vi.fn(),
    ...overrides,
  };
}

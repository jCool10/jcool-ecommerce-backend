import type { DrizzleTx } from '../../../database';
import type { VerifiedEvent } from './ports/payment-gateway.port';
import type { TransactionRunnerPort } from './ports/transaction-runner.port';
import type { WebhookEventRepositoryPort } from './ports/webhook-event-repository.port';

export type ValidEvent = Extract<VerifiedEvent, { kind: 'valid' }>;

interface Dependencies {
  transactionRunner: TransactionRunnerPort;
  webhookEvents: WebhookEventRepositoryPort;
  provider: string;
}

/** Logs the event and applies it in one transaction; a duplicate delivery applies nothing. */
export function applyLoggedEvent<T extends { outcome: 'processed' | 'skipped' }>(
  { transactionRunner, webhookEvents, provider }: Dependencies,
  event: ValidEvent,
  eventId: string,
  apply: (tx: DrizzleTx) => Promise<T>,
): Promise<T | { outcome: 'duplicate' }> {
  return transactionRunner.run(async (tx) => {
    const { inserted } = await webhookEvents.insertIfNew(
      {
        id: eventId,
        provider,
        providerEventId: event.providerEventId,
        type: event.type,
        payload: event.payload,
      },
      tx,
    );
    if (!inserted) return { outcome: 'duplicate' };

    const applied = await apply(tx);
    if (applied.outcome === 'processed') {
      await webhookEvents.markProcessed(eventId, tx);
    } else {
      await webhookEvents.markSkipped(eventId, tx);
    }
    return applied;
  });
}

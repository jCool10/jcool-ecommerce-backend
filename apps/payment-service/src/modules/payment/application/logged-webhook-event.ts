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
  apply: (tx: DrizzleTx) => Promise<T>,
): Promise<T | { outcome: 'duplicate' }> {
  return transactionRunner.run(async (tx) => {
    const { inserted, event: logged } = await webhookEvents.insertIfNew(
      {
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
      await webhookEvents.markProcessed(logged.id as string, tx);
    } else {
      await webhookEvents.markSkipped(logged.id as string, tx);
    }
    return applied;
  });
}

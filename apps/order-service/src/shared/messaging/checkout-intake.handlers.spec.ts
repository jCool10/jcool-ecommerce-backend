import { describe, expect, it, vi } from 'vitest';
import { type DomainEventJob, UnhandledEventError } from '@jcool/messaging';
import type { ProcessCheckoutIntakeUseCase } from '../../modules/order/application/use-cases';
import { CheckoutRequestedHandler } from '../../modules/order/interface/queue/checkout-requested.handler';
import { CheckoutIntakeDispatcher } from './checkout-intake.handlers';

const INTAKE_ID = '0198f0d8-1111-7000-8000-000000000001';

const job = (overrides: Partial<DomainEventJob> = {}): DomainEventJob => ({
  outboxId: '0198f0d8-0000-7000-8000-000000000001',
  aggregateType: 'CheckoutIntake',
  aggregateId: INTAKE_ID,
  eventType: 'checkout.requested',
  payload: { intakeId: INTAKE_ID },
  occurredAt: '2026-12-31T00:00:00.000Z',
  traceparent: null,
  ...overrides,
});

function build(takeNext = vi.fn().mockResolvedValue(true)) {
  const handler = new CheckoutRequestedHandler({ takeNext } as unknown as ProcessCheckoutIntakeUseCase);
  return { dispatcher: new CheckoutIntakeDispatcher(handler), takeNext };
}

describe('CheckoutIntakeDispatcher', () => {
  // A turn and a Try take seconds, which no transaction may be held open for.
  it('takes one checkout before the transaction and leaves the step empty', async () => {
    const { dispatcher, takeNext } = build();

    const step = await dispatcher.prepare(job());

    expect(takeNext).toHaveBeenCalledOnce();
    await expect(step(undefined as never)).resolves.toBeUndefined();
  });

  it('fails the delivery when the checkout could not be moved on, so the queue retries it', async () => {
    const notReady = new Error('engine unreachable');
    const { dispatcher } = build(vi.fn().mockRejectedValue(notReady));

    await expect(dispatcher.prepare(job())).rejects.toBe(notReady);
  });

  it('takes nothing for an event it does not know', async () => {
    const { dispatcher, takeNext } = build();

    await expect(dispatcher.prepare(job({ eventType: 'order.paid' }))).rejects.toBeInstanceOf(UnhandledEventError);
    expect(takeNext).not.toHaveBeenCalled();
  });
});

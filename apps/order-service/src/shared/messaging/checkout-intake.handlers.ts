import { Injectable } from '@nestjs/common';
import {
  type DomainEventDispatcherPort,
  type DomainEventJob,
  type TransactionalStep,
  UnhandledEventError,
} from '@jcool/messaging';
import { CHECKOUT_REQUESTED_EVENT } from '../../modules/order/application/checkout-intake-outbox.mapper';
import { CheckoutRequestedHandler } from '../../modules/order/interface/queue/checkout-requested.handler';

@Injectable()
export class CheckoutIntakeDispatcher implements DomainEventDispatcherPort {
  constructor(private readonly checkoutRequested: CheckoutRequestedHandler) {}

  handles(eventType: string): boolean {
    return eventType === CHECKOUT_REQUESTED_EVENT;
  }

  async prepare(job: DomainEventJob): Promise<TransactionalStep> {
    if (!this.handles(job.eventType)) throw new UnhandledEventError(job.eventType);
    await this.checkoutRequested.process();
    return () => Promise.resolve();
  }
}

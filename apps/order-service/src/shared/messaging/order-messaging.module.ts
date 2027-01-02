import type { DynamicModule, InjectionToken } from '@nestjs/common';
import { ORDER_EVENTS_QUEUE } from '@jcool/internal-contracts/queues/order-events';
import { MessagingModule } from '@jcool/messaging';
import { OrderModule } from '../../modules/order/order.module';
import { ID_GENERATOR } from '../identity/id-generator.port';
import { CheckoutIntakeDispatcher } from './checkout-intake.handlers';
import { OrderEventsAudit, OrderEventsDispatcher } from './order-events.handlers';
import { CHECKOUT_INTAKE_QUEUE, ORDER_CONSUMED_QUEUES, ORDER_EVENT_ROUTES } from './order-events.routes';

const DISPATCHERS: Record<string, InjectionToken> = {
  [ORDER_EVENTS_QUEUE]: OrderEventsDispatcher,
  [CHECKOUT_INTAKE_QUEUE]: CheckoutIntakeDispatcher,
};

export const OrderMessagingModule: DynamicModule = MessagingModule.forRoot({
  routes: ORDER_EVENT_ROUTES,
  queues: ORDER_CONSUMED_QUEUES.map((queue) => ({ ...queue, dispatcher: DISPATCHERS[queue.name] })),
  idGenerator: ID_GENERATOR,
  // One-way: OrderModule reads the outbox port off the global export and never imports this module.
  imports: [OrderModule],
  providers: [OrderEventsAudit, OrderEventsDispatcher, CheckoutIntakeDispatcher],
});

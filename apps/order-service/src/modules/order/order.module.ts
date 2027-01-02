import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
import { createUserServiceClient } from '@jcool/auth-verifier/session-state';
import { durationToMs } from '@jcool/kernel';
import { MailModule } from '@jcool/platform/mail';
import { CircuitBreakerFactory, ResilienceModule } from '@jcool/platform/resilience';
import {
  CancelOrderUseCase,
  CheckoutOrderUseCase,
  ForwardPaymentAuthorizationUseCase,
  PayOrderUseCase,
  ProcessCheckoutIntakeUseCase,
  QueueCheckoutUseCase,
  ReapReservingOrdersUseCase,
  RecoverCheckoutIntakesUseCase,
  RefundOrderUseCase,
  RunCheckoutInvariantsUseCase,
  SettleRefundDebtUseCase,
  SweepCheckoutIntakesUseCase,
  SweepIdempotencyKeysUseCase,
  SweepRejectedOrdersUseCase,
} from './application/use-cases';
import { CheckoutCart } from './application/checkout-cart';
import { CheckoutIntakeQueryService } from './application/checkout-intake-query.service';
import { CheckoutStockGate } from './application/checkout-stock-gate';
import { OrderPlacer } from './application/order-placer';
import { OrderQueryService } from './application/order-query.service';
import { CHECKOUT_INTAKE_REPOSITORY } from './application/ports/checkout-intake-repository.port';
import { ORDER_REPOSITORY } from './application/ports/order-repository.port';
import { CHECKOUT_SAGA_ENGINE } from './application/ports/checkout-saga-engine.port';
import { ORDER_REFUND_ENGINE } from './application/ports/order-refund-engine.port';
import { CART_SNAPSHOT_READER } from './application/ports/cart-snapshot.port';
import { CATALOG_QUERY } from './application/ports/catalog-query.port';
import { CHECKOUT_RATE_LIMIT } from './application/ports/checkout-rate-limit.port';
import { IDEMPOTENCY_STORE } from './application/ports/idempotency-store.port';
import { ORDER_INVENTORY_PARTICIPANT } from './application/ports/order-inventory-participant.port';
import { ORDER_PAYMENT_PARTICIPANT } from './application/ports/order-payment-participant.port';
import { STOCK_GATE } from './application/ports/stock-gate.port';
import { USER_CONTACT, type UserContactPort } from './application/ports/user-contact.port';
import { CHECKOUT_INTAKE_COLLECTOR_PROVIDERS } from './infrastructure/checkout-intake.collector';
import { DrizzleCheckoutIntakeRepository } from './infrastructure/drizzle-checkout-intake.repository';
import { DrizzleOrderRepository } from './infrastructure/drizzle-order.repository';
import { RemoteUserContactAdapter } from './infrastructure/user-contact.adapters';
import { ApiInternalClient, createApiInternalClient } from './infrastructure/api-internal.http-client';
import { CartSnapshotHttpAdapter } from './infrastructure/cart-snapshot.http-adapter';
import { CatalogQueryHttpAdapter } from './infrastructure/catalog-query.http-adapter';
import { createInventoryServiceAdapter } from './infrastructure/order-inventory-participant.http-adapter';
import { createPaymentServiceAdapter } from './infrastructure/order-payment-participant.http-adapter';
import { RedisCheckoutRateLimit } from './infrastructure/redis-checkout-rate-limit';
import { createStockGateAdapter } from './infrastructure/stock-gate.http-adapter';
import { DrizzleIdempotencyKeyRepository } from './infrastructure/drizzle-idempotency-key.repository';
import { ORDER_OVERDUE_COLLECTOR_PROVIDERS } from './infrastructure/order-overdue.collector';
import { ORDER_REFUNDING_COLLECTOR_PROVIDERS } from './infrastructure/order-refunding.collector';
import { CheckoutSagaActivities } from './infrastructure/temporal/checkout-saga.activities';
import { CHECKOUT_SAGA_COLLECTOR_PROVIDERS } from './infrastructure/temporal/checkout-saga.collector';
import { CheckoutSagaWorker } from './infrastructure/temporal/checkout-saga.worker';
import { RefundOrderActivities } from './infrastructure/temporal/refund-order.activities';
import { TemporalReadinessCheck } from './infrastructure/temporal/temporal-readiness.check';
import { TemporalCheckoutSagaEngine } from './infrastructure/temporal/temporal-checkout-saga.engine';
import { TemporalRefundOrderEngine } from './infrastructure/temporal/temporal-refund-order.engine';
import { temporalProviders } from './infrastructure/temporal/temporal.providers';
import { AdminOrderController } from './interface/admin-order.controller';
import { CheckoutAdmissionModule } from './interface/checkout-admission.module';
import { CheckoutIntakeInterceptor } from './interface/checkout-intake.interceptor';
import { CheckoutIntakeRecoveryScheduler } from './interface/checkout-intake-recovery.scheduler';
import { CheckoutInvariantScheduler } from './interface/checkout-invariant.scheduler';
import { CheckoutRateInterceptor } from './interface/checkout-rate.interceptor';
import { CheckoutReservingReaperScheduler } from './interface/checkout-reserving-reaper.scheduler';
import { OrderController } from './interface/order.controller';
import { IdempotencyInterceptor } from './interface/idempotency.interceptor';
import { CheckoutRequestedHandler } from './interface/queue/checkout-requested.handler';
import { OrderPaidMailHandler } from './interface/queue/order-paid-mail.handler';
import { OrderRefundedMailHandler } from './interface/queue/order-refunded-mail.handler';
import { PaymentAuthorizedHandler } from './interface/queue/payment-authorized.handler';
import { RequireIdempotencyKeyGuard } from './interface/require-idempotency-key.guard';

/**
 * Every read or write outside this service — the api's carts and catalog, the inventory-, payment- and
 * user-service — goes over HTTP through an Order-owned adapter bound to an Order port.
 */
@Module({
  imports: [CheckoutAdmissionModule, MailModule, ResilienceModule],
  controllers: [OrderController, AdminOrderController],
  providers: [
    CheckoutOrderUseCase,
    CheckoutCart,
    CheckoutStockGate,
    OrderPlacer,
    PayOrderUseCase,
    CancelOrderUseCase,
    ForwardPaymentAuthorizationUseCase,
    ReapReservingOrdersUseCase,
    RefundOrderUseCase,
    RunCheckoutInvariantsUseCase,
    SettleRefundDebtUseCase,
    QueueCheckoutUseCase,
    ProcessCheckoutIntakeUseCase,
    RecoverCheckoutIntakesUseCase,
    // These register themselves with the shared retention registry on init; nothing here drives them.
    SweepIdempotencyKeysUseCase,
    SweepRejectedOrdersUseCase,
    SweepCheckoutIntakesUseCase,
    OrderQueryService,
    CheckoutIntakeQueryService,
    { provide: ORDER_REPOSITORY, useClass: DrizzleOrderRepository },
    { provide: CHECKOUT_INTAKE_REPOSITORY, useClass: DrizzleCheckoutIntakeRepository },
    {
      provide: ApiInternalClient,
      inject: [ConfigService, CircuitBreakerFactory, ClsService, PinoLogger],
      useFactory: createApiInternalClient,
    },
    {
      provide: CART_SNAPSHOT_READER,
      inject: [ApiInternalClient],
      useFactory: (api: ApiInternalClient) => new CartSnapshotHttpAdapter(api),
    },
    {
      provide: CATALOG_QUERY,
      inject: [ApiInternalClient],
      useFactory: (api: ApiInternalClient) => new CatalogQueryHttpAdapter(api),
    },
    {
      provide: ORDER_INVENTORY_PARTICIPANT,
      inject: [ConfigService, CircuitBreakerFactory, ClsService],
      useFactory: createInventoryServiceAdapter,
    },
    {
      provide: STOCK_GATE,
      inject: [ConfigService, CircuitBreakerFactory, ClsService, PinoLogger],
      useFactory: createStockGateAdapter,
    },
    { provide: CHECKOUT_RATE_LIMIT, useClass: RedisCheckoutRateLimit },
    {
      provide: ORDER_PAYMENT_PARTICIPANT,
      inject: [ConfigService, CircuitBreakerFactory, ClsService],
      useFactory: createPaymentServiceAdapter,
    },
    { provide: IDEMPOTENCY_STORE, useClass: DrizzleIdempotencyKeyRepository },
    {
      provide: USER_CONTACT,
      inject: [ConfigService, CircuitBreakerFactory, ClsService],
      useFactory: (config: ConfigService, breakers: CircuitBreakerFactory, cls: ClsService): UserContactPort =>
        new RemoteUserContactAdapter(
          createUserServiceClient(config, breakers, cls),
          durationToMs(config.getOrThrow<string>('userDirectory.notFoundGrace')),
        ),
    },
    RequireIdempotencyKeyGuard,
    CheckoutIntakeInterceptor,
    CheckoutRateInterceptor,
    IdempotencyInterceptor,
    CheckoutRequestedHandler,
    PaymentAuthorizedHandler,
    OrderPaidMailHandler,
    OrderRefundedMailHandler,
    CheckoutIntakeRecoveryScheduler,
    CheckoutReservingReaperScheduler,
    CheckoutInvariantScheduler,
    ...temporalProviders,
    { provide: CHECKOUT_SAGA_ENGINE, useClass: TemporalCheckoutSagaEngine },
    { provide: ORDER_REFUND_ENGINE, useClass: TemporalRefundOrderEngine },
    CheckoutSagaActivities,
    RefundOrderActivities,
    CheckoutSagaWorker,
    TemporalReadinessCheck,
    ...CHECKOUT_INTAKE_COLLECTOR_PROVIDERS,
    ...CHECKOUT_SAGA_COLLECTOR_PROVIDERS,
    ...ORDER_REFUNDING_COLLECTOR_PROVIDERS,
    ...ORDER_OVERDUE_COLLECTOR_PROVIDERS,
  ],
  // For the event consumers, which route a queued checkout, an authorization, a confirmation and a refund back here.
  exports: [CheckoutRequestedHandler, PaymentAuthorizedHandler, OrderPaidMailHandler, OrderRefundedMailHandler],
})
export class OrderModule {}

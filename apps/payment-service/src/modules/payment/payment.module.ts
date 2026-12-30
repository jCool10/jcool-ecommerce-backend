import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CallerTokenGuard } from '@jcool/platform/internal-api';
import { CircuitBreakerFactory, ResilienceModule } from '@jcool/platform/resilience';
import { PAYMENT_REPOSITORY } from './application/ports/payment-repository.port';
import { WEBHOOK_EVENT_REPOSITORY } from './application/ports/webhook-event-repository.port';
import { PAYMENT_GATEWAY, type PaymentGatewayPort } from './application/ports/payment-gateway.port';
import { TRANSACTION_RUNNER } from './application/ports/transaction-runner.port';
import { PAYMENT_ORDER_REPOSITORY } from './application/ports/payment-order-repository.port';
import { PAYMENT_REFUND_REPOSITORY } from './application/ports/payment-refund-repository.port';
import { RECONCILE_SWEEP_LOCK } from './application/ports/reconcile-sweep-lock.port';
import { PAYMENT_PARTICIPANT } from './application/public/payment-participant.port';
import { ChargeStandingRecorder } from './application/charge-standing-recorder';
import { PaymentParticipantFacade } from './application/payment-participant.facade';
import {
  CancelPaymentUseCase,
  CapturePaymentUseCase,
  HandlePaymentWebhookUseCase,
  OpenPaymentSessionUseCase,
  ProcessDisputeWebhookEventUseCase,
  ProcessRefundWebhookEventUseCase,
  ProcessTccWebhookEventUseCase,
  ProcessWebhookEventUseCase,
  ReconcileTccPaymentsUseCase,
  RecordAuthorizationUseCase,
  RefreshChargeStandingsUseCase,
  RefundPaymentUseCase,
  SettleFailedRefundUseCase,
  SweepWebhookEventsUseCase,
} from './application/use-cases';
import { DrizzlePaymentRepository } from './infrastructure/payment.repository';
import { DrizzlePaymentOrderRepository } from './infrastructure/payment-order.repository';
import { DrizzlePaymentRefundRepository } from './infrastructure/payment-refund.repository';
import { DrizzleWebhookEventRepository } from './infrastructure/webhook-event.repository';
import { DrizzleTransactionRunner } from './infrastructure/drizzle-transaction-runner';
import { PgAdvisoryReconcileSweepLock } from './infrastructure/pg-advisory-reconcile-sweep-lock';
import { PAYMENT_AUTHORIZATION_COLLECTOR_PROVIDERS } from './infrastructure/payment-authorization.collector';
import { REFUND_DEBT_COLLECTOR_PROVIDERS } from './infrastructure/refund-debt.collector';
import { StripeGatewayAdapter, type StripeGatewayOptions } from './infrastructure/gateway/stripe-gateway.adapter';
import { isStripeUnavailable } from './infrastructure/gateway/stripe-fault-classification';
import {
  BreakerPaymentGateway,
  PAYMENT_CAPTURE_BREAKER,
  PAYMENT_GATEWAY_BREAKER,
} from './infrastructure/gateway/breaker-payment-gateway.adapter';
import { PaymentsController } from './interface/internal/payments.controller';
import { WebhookController } from './interface/webhook.controller';
import { ReconciliationScheduler } from './interface/reconciliation.scheduler';
import { IdentityModule } from './identity.module';

// The gateway is fronted by a circuit breaker because it is the one dependency here that lives on
// someone else's network, so it is the one whose slowness can exhaust our request slots.
function createPaymentGateway(config: ConfigService, breakers: CircuitBreakerFactory): PaymentGatewayPort {
  const captureTimeoutMs = config.getOrThrow<number>('payment.captureTimeoutMs');
  const gateway = new StripeGatewayAdapter({
    webhookSecret: config.get<string>('payment.webhookSecret'),
    toleranceSec: config.get<number>('payment.webhookToleranceSec') ?? 300,
    secretKey: config.get<string>('payment.secretKey'),
    successUrl: config.get<string>('payment.successUrl'),
    cancelUrl: config.get<string>('payment.cancelUrl'),
    sessionMinTtlSec: config.getOrThrow<number>('payment.sessionMinTtlSec'),
    sessionExpiryMarginSec: config.getOrThrow<number>('payment.sessionExpiryMarginSec'),
    captureTimeoutMs,
    apiAddress: config.get<StripeGatewayOptions['apiAddress']>('payment.apiAddress'),
  });
  const breaker = breakers.create(PAYMENT_GATEWAY_BREAKER, { isDownstreamFault: isStripeUnavailable });
  // A capture, void or refund can spend up to 2T on the call plus its read-back; the shared 3s budget would
  // cut it off mid-flight and count a slow-but-healthy Stripe as an outage.
  const captureBreaker = breakers.create(PAYMENT_CAPTURE_BREAKER, {
    isDownstreamFault: isStripeUnavailable,
    timeoutMs: 2 * captureTimeoutMs + 1_000,
  });
  return new BreakerPaymentGateway(gateway, breaker, captureBreaker);
}

/** Knows nothing about orders: the order-service's checkout saga drives it through the internal API. */
@Module({
  imports: [ResilienceModule, IdentityModule],
  controllers: [PaymentsController, WebhookController],
  providers: [
    CallerTokenGuard,
    { provide: PAYMENT_REPOSITORY, useClass: DrizzlePaymentRepository },
    { provide: WEBHOOK_EVENT_REPOSITORY, useClass: DrizzleWebhookEventRepository },
    { provide: PAYMENT_GATEWAY, useFactory: createPaymentGateway, inject: [ConfigService, CircuitBreakerFactory] },
    { provide: TRANSACTION_RUNNER, useClass: DrizzleTransactionRunner },
    { provide: PAYMENT_ORDER_REPOSITORY, useClass: DrizzlePaymentOrderRepository },
    { provide: PAYMENT_REFUND_REPOSITORY, useClass: DrizzlePaymentRefundRepository },
    { provide: RECONCILE_SWEEP_LOCK, useClass: PgAdvisoryReconcileSweepLock },
    ChargeStandingRecorder,
    ProcessWebhookEventUseCase,
    ProcessTccWebhookEventUseCase,
    ProcessRefundWebhookEventUseCase,
    ProcessDisputeWebhookEventUseCase,
    HandlePaymentWebhookUseCase,
    ReconcileTccPaymentsUseCase,
    RefreshChargeStandingsUseCase,
    ReconciliationScheduler,
    RecordAuthorizationUseCase,
    OpenPaymentSessionUseCase,
    CapturePaymentUseCase,
    CancelPaymentUseCase,
    RefundPaymentUseCase,
    SettleFailedRefundUseCase,
    { provide: PAYMENT_PARTICIPANT, useClass: PaymentParticipantFacade },
    ...PAYMENT_AUTHORIZATION_COLLECTOR_PROVIDERS,
    ...REFUND_DEBT_COLLECTOR_PROVIDERS,
    // Registers itself with the shared retention registry on init; nothing here drives it.
    SweepWebhookEventsUseCase,
  ],
})
export class PaymentModule {}

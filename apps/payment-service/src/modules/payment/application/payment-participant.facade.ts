import { Inject, Injectable } from '@nestjs/common';
import { METRICS, type MetricsPort, type TccBranchOutcome, type TccOp } from '@jcool/metrics-port';
import { PAYMENT_ORDER_REPOSITORY, type PaymentOrderRepositoryPort } from './ports/payment-order-repository.port';
import type {
  CancelOutcome,
  CaptureOutcome,
  OpenSessionInput,
  OpenSessionResult,
  PaymentParticipant,
  PaymentParticipantStatus,
  RefundOutcome,
  RefundResult,
  SettleRefundInput,
  SettleRefundResult,
} from './public/payment-participant.port';
import { CancelPaymentUseCase } from './use-cases/cancel-payment.use-case';
import { CapturePaymentUseCase } from './use-cases/capture-payment.use-case';
import { OpenPaymentSessionUseCase } from './use-cases/open-payment-session.use-case';
import { RefundPaymentUseCase } from './use-cases/refund-payment.use-case';
import { SettleFailedRefundUseCase } from './use-cases/settle-failed-refund.use-case';

type ParticipantOutcome =
  OpenSessionResult['outcome'] | CaptureOutcome | CancelOutcome | RefundOutcome | SettleRefundResult['outcome'];

const OUTCOME_LABEL: Record<ParticipantOutcome, TccBranchOutcome> = {
  OPENED: 'opened',
  CLOSED: 'closed',
  REFUSED: 'refused',
  CAPTURED: 'captured',
  IDEMPOTENT: 'idempotent',
  NOT_CAPTURABLE: 'not_capturable',
  CONFLICT: 'conflict',
  CANCELLED: 'cancelled',
  FENCED: 'fenced',
  CAPTURED_CONFLICT: 'captured_conflict',
  REFUNDED: 'refunded',
  PENDING: 'refund_pending',
  REFUND_FAILED: 'refund_failed',
  NOT_REFUNDABLE: 'not_refundable',
  SETTLED: 'settled',
  NOT_OWED: 'not_owed',
  DISPUTED: 'disputed',
  UNDERPAID: 'underpaid',
};

@Injectable()
export class PaymentParticipantFacade implements PaymentParticipant {
  constructor(
    private readonly openPaymentSession: OpenPaymentSessionUseCase,
    private readonly capturePayment: CapturePaymentUseCase,
    private readonly cancelPayment: CancelPaymentUseCase,
    private readonly refundPayment: RefundPaymentUseCase,
    private readonly settleFailedRefund: SettleFailedRefundUseCase,
    @Inject(PAYMENT_ORDER_REPOSITORY) private readonly headers: PaymentOrderRepositoryPort,
    @Inject(METRICS) private readonly metrics: MetricsPort,
  ) {}

  openSession(input: OpenSessionInput): Promise<OpenSessionResult> {
    return this.observe(
      'open_session',
      () => this.openPaymentSession.execute(input),
      (result) => result.outcome,
    );
  }

  capture({ orderId }: { orderId: string }): Promise<CaptureOutcome> {
    return this.observe(
      'capture',
      () => this.capturePayment.execute(orderId),
      (outcome) => outcome,
    );
  }

  cancel({ orderId }: { orderId: string }): Promise<CancelOutcome> {
    return this.observe(
      'cancel',
      () => this.cancelPayment.execute(orderId),
      (outcome) => outcome,
    );
  }

  refund({ orderId, requestedBy }: { orderId: string; requestedBy: string }): Promise<RefundResult> {
    return this.observe(
      'refund',
      () => this.refundPayment.execute(orderId, requestedBy),
      (result) => result.outcome,
    );
  }

  settleRefund(input: SettleRefundInput): Promise<SettleRefundResult> {
    return this.observe(
      'settle_refund',
      () => this.settleFailedRefund.execute(input),
      (result) => result.outcome,
    );
  }

  async statusOf(orderIds: string[]): Promise<Map<string, PaymentParticipantStatus>> {
    if (orderIds.length === 0) return new Map();
    return this.headers.findParticipantStatuses(orderIds);
  }

  private async observe<T>(op: TccOp, run: () => Promise<T>, outcomeOf: (result: T) => ParticipantOutcome): Promise<T> {
    try {
      const result = await run();
      this.metrics.recordTccBranch('payment', op, OUTCOME_LABEL[outcomeOf(result)]);
      return result;
    } catch (error) {
      this.metrics.recordTccBranch('payment', op, 'error');
      throw error;
    }
  }
}

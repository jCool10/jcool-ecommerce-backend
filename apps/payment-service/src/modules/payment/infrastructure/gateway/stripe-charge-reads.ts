import Stripe from 'stripe';
import type { ReportedCharge, ReportedDispute } from '../../domain/charge-standing';
import { PaymentGatewayError } from '../../application/ports/payment-gateway.port';

export type StripeDisputes = Pick<Stripe['disputes'], 'list' | 'retrieve'>;

const LIST_LIMIT = 100;

/** Reads what became of a captured charge. Never writes: a dispute is answered in the dashboard. */
export class StripeChargeReads {
  constructor(
    private readonly refunds: Pick<Stripe['refunds'], 'list'>,
    private readonly disputes: StripeDisputes,
    private readonly bounded: Stripe.RequestOptions,
  ) {}

  async dispute(disputeId: string): Promise<ReportedDispute> {
    try {
      return toReportedDispute(await this.disputes.retrieve(disputeId, undefined, this.bounded));
    } catch (error) {
      throw new PaymentGatewayError(`Stripe dispute retrieve failed (${describe(error)})`, error);
    }
  }

  async charge(intentId: string): Promise<ReportedCharge> {
    const ofIntent = { payment_intent: intentId, limit: LIST_LIMIT };
    let refunds: Stripe.ApiList<Stripe.Refund>;
    let disputes: Stripe.ApiList<Stripe.Dispute>;
    try {
      [refunds, disputes] = await Promise.all([
        this.refunds.list(ofIntent, this.bounded),
        this.disputes.list(ofIntent, this.bounded),
      ]);
    } catch (error) {
      throw new PaymentGatewayError(`Stripe charge read failed (${describe(error)})`, error);
    }
    // A cut-off list would overstate what the buyer is owed.
    if (refunds.has_more || disputes.has_more) {
      throw new PaymentGatewayError(`${intentId} has more refunds or disputes than one page lists`);
    }
    return {
      refunds: refunds.data.map(({ status, amount }) => ({ status, amountMinor: amount })),
      disputes: disputes.data.map(toReportedDispute),
    };
  }
}

function toReportedDispute(dispute: Stripe.Dispute): ReportedDispute {
  const intent = dispute.payment_intent;
  return {
    disputeId: dispute.id,
    intentId: typeof intent === 'string' ? intent : (intent?.id ?? null),
    status: dispute.status,
    amountMinor: dispute.amount,
    currency: dispute.currency,
  };
}

function describe(error: unknown): string {
  return error instanceof Stripe.errors.StripeError ? `${error.type}: ${error.message}` : String(error);
}

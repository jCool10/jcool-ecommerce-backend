import { v7 as uuidv7 } from 'uuid';
import type { ReportedDispute } from '../domain/charge-standing';
import { PaymentGatewayError } from '../application/ports/payment-gateway.port';
import type { FakeCharge } from './fake-stripe-refunds';

const CLOSED: ReadonlySet<string> = new Set(['won', 'lost', 'warning_closed']);

/** The bank's disputes for the fake gateway, moved by the test the way a bank moves them: unasked. */
export class FakeStripeDisputes {
  private readonly disputes = new Map<string, ReportedDispute>();

  constructor(private readonly chargeOf: (intentId: string) => FakeCharge | undefined) {}

  /** The whole charge unless told otherwise. Returns the dispute's id. */
  open(intentId: string, amountMinor?: number): string {
    const charge = this.chargeOf(intentId);
    if (!charge) throw new Error(`fake gateway has no intent ${intentId}`);
    const disputeId = `du_fake_${uuidv7().replace(/-/g, '')}`;
    this.disputes.set(disputeId, {
      disputeId,
      intentId,
      status: 'needs_response',
      amountMinor: amountMinor ?? charge.amountMinor,
      currency: charge.currency,
    });
    return disputeId;
  }

  move(disputeId: string, status: string): void {
    this.require(disputeId).status = status;
  }

  isOpen(intentId: string): boolean {
    return this.of(intentId).some(({ status }) => !CLOSED.has(status));
  }

  of(intentId: string): ReportedDispute[] {
    return [...this.disputes.values()]
      .filter((dispute) => dispute.intentId === intentId)
      .map((dispute) => ({ ...dispute }));
  }

  retrieve(disputeId: string): ReportedDispute {
    return { ...this.require(disputeId) };
  }

  private require(disputeId: string): ReportedDispute {
    const dispute = this.disputes.get(disputeId);
    if (!dispute) throw new PaymentGatewayError(`fake gateway has no dispute ${disputeId}`);
    return dispute;
  }
}

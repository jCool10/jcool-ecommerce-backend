/** A bank dispute of the charge, as Stripe holds it now. */
export interface ReportedDispute {
  disputeId: string;
  intentId: string | null;
  /** Stripe's own word: a value this shop does not know must read as unclear, never as closed. */
  status: string;
  amountMinor: number;
  currency: string;
}

/** Everything that moved money back out of a captured charge, whoever started it. */
export interface ReportedCharge {
  refunds: ReadonlyArray<{ status: string | null; amountMinor: number }>;
  disputes: readonly ReportedDispute[];
}

/**
 * `needs_response`: Stripe waits for the shop. `under_review`: the bank is deciding. `unclear`: Stripe
 * does not say who has the money, and may never, so a person has to decide. When a charge has several
 * disputes, the one listed first here stands for them all.
 */
export const DISPUTE_STAGES = ['needs_response', 'under_review', 'unclear'] as const;
export type DisputeStage = (typeof DISPUTE_STAGES)[number];

/** Someone outside the shop is still deciding, so the debt has to wait for them. */
export const DISPUTE_STAGES_THAT_END: readonly DisputeStage[] = ['needs_response', 'under_review'];

export interface ChargeStanding {
  /** Null when no dispute is open. */
  disputeStage: DisputeStage | null;
  /** What the shop still has of the buyer's money. Not to be paid back by hand while a dispute is open. */
  owedMinor: number;
}

const AWAITING_SHOP: ReadonlySet<string> = new Set([
  'needs_response',
  'warning_needs_response',
  'appeal_needs_response',
]);
const AWAITING_BANK: ReadonlySet<string> = new Set(['under_review', 'warning_under_review', 'appeal_under_review']);
const SHOP_KEPT_THE_MONEY: ReadonlySet<string> = new Set(['won', 'warning_closed']);
// A refund still pending counts as returned: paying by hand beside it would pay twice.
const RETURNED_NOTHING: ReadonlySet<string | null> = new Set(['failed', 'canceled']);

/** Refusals that say a dispute exists, whether or not Stripe lists it yet. */
const DISPUTE_REFUSALS: ReadonlySet<string | null> = new Set(['charge_disputed', 'refund_disputed_payment']);

export function chargeStanding(
  charge: { amountMinor: number; currency: string; refundFailure: string | null },
  { refunds, disputes }: ReportedCharge,
): ChargeStanding {
  const stages = disputes.map((dispute) => stageOf(dispute, charge.currency));
  if (disputes.length === 0 && DISPUTE_REFUSALS.has(charge.refundFailure)) stages.push('unclear');

  const refunded = sum(refunds.filter(({ status }) => !RETURNED_NOTHING.has(status)));
  const takenByBank = sum(disputes.filter((dispute) => isLost(dispute, charge.currency)));
  return {
    disputeStage: DISPUTE_STAGES.find((stage) => stages.includes(stage)) ?? null,
    owedMinor: Math.max(0, charge.amountMinor - refunded - takenByBank),
  };
}

function stageOf(dispute: ReportedDispute, currency: string): DisputeStage | null {
  if (AWAITING_SHOP.has(dispute.status)) return 'needs_response';
  if (AWAITING_BANK.has(dispute.status)) return 'under_review';
  return SHOP_KEPT_THE_MONEY.has(dispute.status) || isLost(dispute, currency) ? null : 'unclear';
}

/** An amount in another currency cannot be set against the charge, so it is left for a person. */
function isLost(dispute: ReportedDispute, currency: string): boolean {
  return dispute.status === 'lost' && dispute.currency.toUpperCase() === currency.toUpperCase();
}

function sum(amounts: ReadonlyArray<{ amountMinor: number }>): number {
  return amounts.reduce((total, { amountMinor }) => total + amountMinor, 0);
}

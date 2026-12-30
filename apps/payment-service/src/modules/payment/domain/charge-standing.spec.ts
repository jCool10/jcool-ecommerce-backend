import { describe, expect, it } from 'vitest';
import { chargeStanding, type ReportedCharge, type ReportedDispute } from './charge-standing';

const CHARGE = { amountMinor: 150_000, currency: 'VND', refundFailure: 'expired_or_canceled_card' };

const dispute = (status: string, amountMinor = CHARGE.amountMinor, currency = 'vnd'): ReportedDispute => ({
  disputeId: 'du_1',
  intentId: 'pi_1',
  status,
  amountMinor,
  currency,
});
const refund = (status: string | null, amountMinor: number) => ({ status, amountMinor });
const standing = (reported: Partial<ReportedCharge>, charge: Partial<typeof CHARGE> = {}) =>
  chargeStanding({ ...CHARGE, ...charge }, { refunds: [], disputes: [], ...reported });

describe('chargeStanding', () => {
  it('owes the whole charge when nothing went back', () => {
    expect(standing({})).toEqual({ disputeStage: null, owedMinor: 150_000 });
  });

  it('takes off every refund that returned money or still may, whoever made it', () => {
    const refunds = [
      refund('succeeded', 30_000),
      refund('pending', 20_000),
      refund('requires_action', 10_000),
      refund(null, 5_000),
      refund('failed', 150_000),
      refund('canceled', 150_000),
    ];

    expect(standing({ refunds })).toEqual({ disputeStage: null, owedMinor: 85_000 });
  });

  it.each(['needs_response', 'warning_needs_response', 'appeal_needs_response'])(
    'waits on the shop while a dispute reads %s',
    (status) => {
      expect(standing({ disputes: [dispute(status)] }).disputeStage).toBe('needs_response');
    },
  );

  // `prevented` is documented without saying whether the buyer got the money.
  it.each([
    ['under_review', 'under_review'],
    ['warning_under_review', 'under_review'],
    ['appeal_under_review', 'under_review'],
    ['prevented', 'unclear'],
    ['a_status_from_next_year', 'unclear'],
  ])('leaves a dispute that reads %s %s, with nothing taken off', (status, disputeStage) => {
    expect(standing({ disputes: [dispute(status)] })).toEqual({ disputeStage, owedMinor: 150_000 });
  });

  it.each(['won', 'warning_closed'])('owes the whole charge again once a dispute reads %s', (status) => {
    expect(standing({ disputes: [dispute(status)] })).toEqual({ disputeStage: null, owedMinor: 150_000 });
  });

  it('owes nothing after losing the whole charge, and the rest after losing part of it', () => {
    expect(standing({ disputes: [dispute('lost')] })).toEqual({ disputeStage: null, owedMinor: 0 });
    expect(standing({ disputes: [dispute('lost', 100_000)] })).toEqual({ disputeStage: null, owedMinor: 50_000 });
  });

  it('takes off a partial refund and a lost dispute together, and never goes below zero', () => {
    const lost = dispute('lost', 100_000);

    expect(standing({ refunds: [refund('succeeded', 30_000)], disputes: [lost] }).owedMinor).toBe(20_000);
    expect(standing({ refunds: [refund('succeeded', 80_000)], disputes: [lost] }).owedMinor).toBe(0);
  });

  it('reports the dispute that waits on the shop when several are open', () => {
    const disputes = [dispute('lost', 10_000), dispute('under_review', 10_000), dispute('needs_response', 10_000)];

    expect(standing({ disputes })).toEqual({ disputeStage: 'needs_response', owedMinor: 140_000 });
  });

  it('waits for the bank before asking a person to decide', () => {
    expect(standing({ disputes: [dispute('prevented'), dispute('under_review')] }).disputeStage).toBe('under_review');
  });

  it('calls a dispute lost in another currency unclear', () => {
    expect(standing({ disputes: [dispute('lost', 600, 'usd')] })).toEqual({
      disputeStage: 'unclear',
      owedMinor: 150_000,
    });
  });

  it.each(['charge_disputed', 'refund_disputed_payment'])(
    'believes a refund refused with %s although Stripe lists no dispute',
    (refundFailure) => {
      expect(standing({}, { refundFailure }).disputeStage).toBe('unclear');
      expect(standing({ disputes: [dispute('won')] }, { refundFailure }).disputeStage).toBeNull();
    },
  );
});

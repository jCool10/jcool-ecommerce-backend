import { ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { OrderStatus } from '../../domain/order-status';
import { Order } from '../../domain/order.entity';
import { CheckoutUnavailableError } from '../checkout-unavailable.error';
import type { OrderPaymentParticipantPort, RefundSettlementResult } from '../ports/order-payment-participant.port';
import type { OrderRepositoryPort } from '../ports/order-repository.port';
import { SettleRefundDebtUseCase } from './settle-refund-debt.use-case';

const ORDER_ID = '01a2ba95-d0b7-7450-b3d4-8a7aea122401';
const SETTLEMENT = {
  settledBy: '01a2ba95-d0b7-7450-b3d4-8a7aea122404',
  amountMinor: 100_000,
  note: 'transfer to account 0123',
};

const paid = Order.rehydrate({
  id: ORDER_ID,
  userId: 'buyer-1',
  status: OrderStatus.PAID,
  currency: 'VND',
  items: [],
  totalAmountMinor: 100_000,
  placedAt: new Date('2026-11-01T08:00:00Z'),
  finalizeReason: null,
});

function build(answer: RefundSettlementResult | Error, order: Order | null = paid) {
  const settleRefund = vi.fn(() => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)));
  const info = vi.fn();
  const useCase = new SettleRefundDebtUseCase(
    { findById: () => Promise.resolve(order) } as unknown as OrderRepositoryPort,
    { settleRefund } as unknown as OrderPaymentParticipantPort,
    fakePinoLogger({ info }),
  );
  return { useCase, settleRefund, info };
}

describe('SettleRefundDebtUseCase', () => {
  it.each(['SETTLED', 'IDEMPOTENT'] as const)('answers the unchanged order when payment says %s', async (outcome) => {
    const { useCase, settleRefund } = build({ outcome });

    await expect(useCase.execute(ORDER_ID, SETTLEMENT)).resolves.toMatchObject({
      id: ORDER_ID,
      status: OrderStatus.PAID,
    });
    expect(settleRefund).toHaveBeenCalledExactlyOnceWith(ORDER_ID, SETTLEMENT);
  });

  it.each<[RefundSettlementResult, Record<string, unknown>]>([
    [{ outcome: 'NOT_OWED' }, { code: 'REFUND_NOT_OWED' }],
    [{ outcome: 'DISPUTED' }, { code: 'CHARGE_DISPUTED' }],
    [
      { outcome: 'UNDERPAID', owedMinor: 150_000 },
      { code: 'SETTLEMENT_TOO_LOW', owedMinor: 150_000 },
    ],
  ])('answers 409 when payment says %j', async (answer, body) => {
    const error = await build(answer)
      .useCase.execute(ORDER_ID, SETTLEMENT)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual(body);
  });

  it('answers 404 for an unknown order, before payment hears of it', async () => {
    const { useCase, settleRefund } = build({ outcome: 'SETTLED' }, null);

    await expect(useCase.execute(ORDER_ID, SETTLEMENT)).rejects.toBeInstanceOf(NotFoundException);
    expect(settleRefund).not.toHaveBeenCalled();
  });

  it('asks for a retry when payment gave no answer', async () => {
    const { useCase } = build(new Error('timeout'));

    await expect(useCase.execute(ORDER_ID, SETTLEMENT)).rejects.toBeInstanceOf(CheckoutUnavailableError);
  });

  it('never logs the note', async () => {
    const { useCase, info } = build({ outcome: 'SETTLED' });

    await useCase.execute(ORDER_ID, SETTLEMENT);

    expect(info).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(info.mock.calls)).not.toContain(SETTLEMENT.note);
  });
});

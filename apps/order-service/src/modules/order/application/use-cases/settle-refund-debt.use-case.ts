import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { CheckoutUnavailableError } from '../checkout-unavailable.error';
import {
  ORDER_PAYMENT_PARTICIPANT,
  type OrderPaymentParticipantPort,
  type RefundSettlementInput,
  type RefundSettlementResult,
} from '../ports/order-payment-participant.port';
import { ORDER_REPOSITORY, type OrderRepositoryPort } from '../ports/order-repository.port';
import { toView, type OrderView } from '../order-view.mapper';

const LOG_CONTEXT = 'SettleRefundDebt';

/**
 * An admin paid a buyer back by hand after the provider failed the refund. Payment holds the debt and
 * decides; the order does not move, because its refund did fail.
 */
@Injectable()
export class SettleRefundDebtUseCase {
  constructor(
    @Inject(ORDER_REPOSITORY) private readonly orderRepo: OrderRepositoryPort,
    @Inject(ORDER_PAYMENT_PARTICIPANT) private readonly payment: OrderPaymentParticipantPort,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  async execute(orderId: string, settlement: RefundSettlementInput): Promise<OrderView> {
    const order = await this.orderRepo.findById(orderId);
    if (!order) {
      throw new NotFoundException(`Order not found: ${orderId}`);
    }

    let answer: RefundSettlementResult;
    try {
      answer = await this.payment.settleRefund(orderId, settlement);
    } catch (error) {
      throw new CheckoutUnavailableError(orderId, 'refund settlement unconfirmed', { cause: error });
    }
    const { settledBy: adminId, amountMinor } = settlement;
    this.logger.info(
      { orderId, adminId, amountMinor, outcome: answer.outcome },
      'refund settlement recorded or refused',
    );
    switch (answer.outcome) {
      case 'SETTLED':
      case 'IDEMPOTENT':
        return toView(order);
      case 'NOT_OWED':
        throw new ConflictException({ code: 'REFUND_NOT_OWED' });
      case 'DISPUTED':
        throw new ConflictException({ code: 'CHARGE_DISPUTED' });
      case 'UNDERPAID':
        throw new ConflictException({ code: 'SETTLEMENT_TOO_LOW', owedMinor: answer.owedMinor });
    }
  }
}

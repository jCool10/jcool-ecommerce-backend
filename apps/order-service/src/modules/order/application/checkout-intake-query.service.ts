import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CheckoutSagaConfig } from '../../../config/checkout-saga.config';
import type { CheckoutIntake, CheckoutIntakeStatus } from '../domain/checkout-intake';
import {
  CHECKOUT_INTAKE_REPOSITORY,
  type CheckoutIntakeRepositoryPort,
  type RequestKeyTarget,
} from './ports/checkout-intake-repository.port';

export interface CheckoutIntakeView {
  id: string;
  status: CheckoutIntakeStatus;
  /** Only once PLACED: until then the order may never be written, or be written under another id. */
  orderId: string | null;
  code: string | null;
  /** While QUEUED: how long the checkouts ahead take at the checkout rate. */
  estimatedWaitSec: number | null;
  createdAt: Date;
  expiresAt: Date;
}

@Injectable()
export class CheckoutIntakeQueryService {
  private readonly perSec: number;

  constructor(
    @Inject(CHECKOUT_INTAKE_REPOSITORY) private readonly intakes: CheckoutIntakeRepositoryPort,
    config: ConfigService,
  ) {
    this.perSec = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga').admitPerSec;
  }

  findByKey(userId: string, idempotencyKey: string): Promise<RequestKeyTarget | null> {
    return this.intakes.findByKey(userId, idempotencyKey);
  }

  async getOne(userId: string, id: string): Promise<CheckoutIntakeView> {
    const intake = await this.intakes.findForUser(id, userId);
    if (!intake) throw new NotFoundException('Checkout not found');
    return this.toView(intake);
  }

  async toView(intake: CheckoutIntake, ahead?: number): Promise<CheckoutIntakeView> {
    const { id, status, code, orderId, createdAt, expiresAt } = intake;
    return {
      id,
      status,
      orderId: status === 'PLACED' ? orderId : null,
      code,
      estimatedWaitSec: status === 'QUEUED' ? await this.estimateWait(intake, ahead) : null,
      createdAt,
      expiresAt,
    };
  }

  private async estimateWait(intake: CheckoutIntake, ahead?: number): Promise<number | null> {
    if (this.perSec === 0) return null;
    return Math.ceil(((ahead ?? (await this.intakes.countAhead(intake))) + 1) / this.perSec);
  }
}

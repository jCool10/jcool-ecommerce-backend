import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import { METRICS, type MetricsPort } from '@jcool/metrics-port';
import { INTAKE_TURN_WAIT_SEC } from '../../../../config/checkout-intake.config';
import type { CheckoutSagaConfig } from '../../../../config/checkout-saga.config';
import { ID_GENERATOR, mintOne, type IdGeneratorPort } from '../../../../shared/identity/id-generator.port';
import { finalizeReasonOf } from '../../domain/checkout-saga';
import { INTAKE_OUT_OF_STOCK, isOpen, toDraftOrder, type CheckoutIntake } from '../../domain/checkout-intake';
import type { Order } from '../../domain/order.entity';
import { OrderStatus } from '../../domain/order-status';
import { CheckoutStockGate } from '../checkout-stock-gate';
import { OrderPlacer } from '../order-placer';
import {
  CHECKOUT_INTAKE_REPOSITORY,
  type CheckoutIntakeRepositoryPort,
  type IntakeSettlement,
} from '../ports/checkout-intake-repository.port';
import { CHECKOUT_RATE_LIMIT, type CheckoutRateLimitPort } from '../ports/checkout-rate-limit.port';
import { CHECKOUT_SAGA_ENGINE, type CheckoutSagaEnginePort } from '../ports/checkout-saga-engine.port';
import { ORDER_REPOSITORY, type OrderRepositoryPort, type ReservingCreateResult } from '../ports/order-repository.port';

const LOG_CONTEXT = 'ProcessCheckoutIntake';

// Longer than an order's write and its wait for the Try, so only a worker that died loses its checkout.
export const INTAKE_LEASE_MS = 30_000;
// Each about as long as a worker may take to close on shutdown. A wait that runs out is retried.
const TURN_WAIT_MS = INTAKE_TURN_WAIT_SEC * 1_000;
const ENGINE_WAIT_MS = 4_000;
const ENGINE_POLL_MS = 500;

const SETTLED_LABEL = { PLACED: 'placed', REFUSED: 'refused', EXPIRED: 'expired' } as const;

/** A checkout is still open and could not be moved on now. Null: it did not come to taking one. */
export class CheckoutIntakeNotReadyError extends Error {
  constructor(
    public readonly intakeId: string | null,
    reason: string,
    options?: { cause?: unknown },
  ) {
    super(intakeId ? `Queued checkout ${intakeId} is not ready: ${reason}` : `No checkout taken: ${reason}`, options);
    this.name = 'CheckoutIntakeNotReadyError';
  }
}

/**
 * Takes one queued checkout as far as it can go. Every step is written down before the next, so the sweep can
 * pick up where a dead worker stopped, and never writes a second order.
 */
@Injectable()
export class ProcessCheckoutIntakeUseCase {
  private readonly paymentDeadlineMs: number;

  constructor(
    @Inject(CHECKOUT_INTAKE_REPOSITORY) private readonly intakes: CheckoutIntakeRepositoryPort,
    @Inject(ORDER_REPOSITORY) private readonly orderRepo: OrderRepositoryPort,
    @Inject(CHECKOUT_SAGA_ENGINE) private readonly engine: CheckoutSagaEnginePort,
    private readonly placer: OrderPlacer,
    private readonly gate: CheckoutStockGate,
    @Inject(CHECKOUT_RATE_LIMIT) private readonly rateLimit: CheckoutRateLimitPort,
    @Inject(ID_GENERATOR) private readonly idGenerator: IdGeneratorPort,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
    this.paymentDeadlineMs = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga').paymentDeadlineSec * 1000;
  }

  /**
   * Takes the checkout that has waited longest. Which one is decided here and not by the message that asked, so
   * one that is retried or queued again keeps its place. False: none was waiting.
   */
  async takeNext(): Promise<boolean> {
    if (!(await this.intakes.hasQueued())) return false;
    // Before the order exists: one written now would be given up as too old by the time the engine is back.
    await this.waitForEngine();
    if (!(await this.rateLimit.takeTurn(TURN_WAIT_MS))) {
      throw new CheckoutIntakeNotReadyError(null, 'no turn of the checkout rate');
    }
    const { now, leaseUntil } = newLease();
    const claimed = await this.intakes.claimNext(now, leaseUntil);
    if (!claimed) return false;
    await this.carryOn(claimed);
    return true;
  }

  /** Carries on for a worker that died, on the turn it had taken. */
  async resume(intakeId: string): Promise<void> {
    const { now, leaseUntil } = newLease();
    const claimed = await this.intakes.reclaim(intakeId, now, leaseUntil);
    if (claimed) await this.carryOn(claimed);
  }

  async expire(intake: CheckoutIntake): Promise<void> {
    await this.settle(intake, { status: 'EXPIRED', code: null });
  }

  private async carryOn(claimed: CheckoutIntake): Promise<void> {
    try {
      await this.place(claimed);
    } catch (error) {
      await this.intakes.release(claimed.id, claimed.orderId).catch((caught: unknown) => {
        this.logger.warn(
          { intakeId: claimed.id, err: toError(caught) },
          'queued checkout keeps its lease until it lapses',
        );
      });
      throw error;
    }
  }

  private async place(intake: CheckoutIntake): Promise<void> {
    const written = await this.writeOrder(intake);
    if (!written) return;
    if (written.order.status === OrderStatus.REJECTED) return this.afterRejection(intake, written.order);

    const placement = await this.placer.place(written);
    switch (placement.kind) {
      case 'held':
      case 'held-before':
        return this.settle(intake, { status: 'PLACED', code: null });
      case 'refused':
        // Lost to other writers of the same stock, which may well be left. Only this answer tells it from sold
        // out: the order ends the same way, so one resumed after that is refused.
        return placement.outcome === 'CONTENDED'
          ? this.queueAgain(intake, 'try CONTENDED')
          : this.settle(intake, { status: 'REFUSED', code: INTAKE_OUT_OF_STOCK });
      case 'unanswered': {
        const order = await this.orderRepo.findById(intake.orderId);
        if (order?.status === OrderStatus.REJECTED) return this.afterRejection(intake, order);
        throw new CheckoutIntakeNotReadyError(intake.id, placement.reason, { cause: placement.cause });
      }
    }
  }

  /** null: the checkout ended without an order, here or elsewhere. */
  private async writeOrder(intake: CheckoutIntake): Promise<ReservingCreateResult | null> {
    const existing = await this.orderRepo.findById(intake.orderId);
    if (existing) return { created: false, order: existing };
    if (isOverdue(intake)) {
      await this.expire(intake);
      return null;
    }

    const now = new Date();
    const order = toDraftOrder(intake).reserve(now, new Date(now.getTime() + this.paymentDeadlineMs));
    const saved = await this.intakes.createOrder(intake, order, await this.idGenerator.mint(order.items.length));
    return saved && { created: true, order: saved };
  }

  private async afterRejection(intake: CheckoutIntake, { finalizeReason }: Order): Promise<void> {
    if (finalizeReason === finalizeReasonOf('TRY_FAILED')) {
      return this.settle(intake, { status: 'REFUSED', code: INTAKE_OUT_OF_STOCK });
    }
    // The Try timed out or came too late, which says nothing about stock: the buyer is still owed an answer.
    return this.queueAgain(intake, finalizeReason);
  }

  private async queueAgain(intake: CheckoutIntake, reason: string | null | undefined): Promise<void> {
    if (isOverdue(intake)) return this.expire(intake);
    if (!(await this.intakes.requeue(intake, await mintOne(this.idGenerator)))) return;
    await this.giveBackPlace(intake);
    this.metrics.recordCheckoutIntakeRequeued();
    this.logger.warn(
      { intakeId: intake.id, orderId: intake.orderId, reason },
      'queued checkout got no answer about its stock, queued again under a new order',
    );
  }

  private async settle(intake: CheckoutIntake, settlement: IntakeSettlement): Promise<void> {
    if (!(await this.intakes.settle(intake.id, intake.orderId, settlement))) {
      const current = await this.intakes.find(intake.id);
      if (current && isOpen(current)) {
        throw new CheckoutIntakeNotReadyError(intake.id, `could not end ${settlement.status}`);
      }
      return;
    }
    // A hold took the place over; without one it goes to the next buyer now rather than when it lapses.
    if (settlement.status !== 'PLACED') await this.giveBackPlace(intake);

    const waitedSec = (Date.now() - intake.createdAt.getTime()) / 1000;
    this.metrics.recordCheckoutIntakeSettled(SETTLED_LABEL[settlement.status], waitedSec);
    this.logger.info(
      { intakeId: intake.id, orderId: intake.orderId, ...settlement, waitedSec },
      'queued checkout settled',
    );
  }

  private async giveBackPlace({ orderId }: CheckoutIntake): Promise<void> {
    if (this.gate.active) await this.gate.cancel(orderId);
  }

  private async waitForEngine(): Promise<void> {
    const until = Date.now() + ENGINE_WAIT_MS;
    while (!(await this.engine.isReachable())) {
      if (Date.now() >= until) throw new CheckoutIntakeNotReadyError(null, 'checkout saga engine unreachable');
      await new Promise((resolve) => setTimeout(resolve, ENGINE_POLL_MS));
    }
  }
}

function newLease(): { now: Date; leaseUntil: Date } {
  const now = new Date();
  return { now, leaseUntil: new Date(now.getTime() + INTAKE_LEASE_MS) };
}

const isOverdue = ({ expiresAt }: CheckoutIntake): boolean => expiresAt.getTime() <= Date.now();

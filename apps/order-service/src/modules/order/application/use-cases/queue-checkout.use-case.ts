import { ConflictException, HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { METRICS, type MetricsPort } from '@jcool/metrics-port';
import type { CheckoutIntakeConfig } from '../../../../config/checkout-intake.config';
import type { CheckoutSagaConfig } from '../../../../config/checkout-saga.config';
import { ID_GENERATOR, type IdGeneratorPort } from '../../../../shared/identity/id-generator.port';
import { toIntakeLines } from '../../domain/checkout-intake';
import { refusalOf, type IntakeLimits, type IntakeRefusal } from '../../domain/checkout-intake-limits';
import { MAX_PENDING_ORDERS_PER_USER } from '../../order.constants';
import { CheckoutCart } from '../checkout-cart';
import { CheckoutStockGate } from '../checkout-stock-gate';
import { CheckoutOverloadedError } from '../checkout-unavailable.error';
import {
  CHECKOUT_INTAKE_REPOSITORY,
  type CheckoutIntakeRepositoryPort,
  type RequestKeyTarget,
} from '../ports/checkout-intake-repository.port';
import { CHECKOUT_RATE_LIMIT, type CheckoutRateLimitPort } from '../ports/checkout-rate-limit.port';
import { tooManyPendingOrders } from '../too-many-pending-orders';

const LOG_CONTEXT = 'QueueCheckout';

// On top of the longest wait the queue is sized for: how long an accepted checkout may still need to get
// its order written before it expires.
const EXPIRY_SLACK_MS = 15_000;

export interface QueueCheckoutInput {
  userId: string;
  idempotencyKey: string;
  /** null when it cannot be told; the limit per network then does not apply. */
  clientNetwork: string | null;
}

/**
 * Accepts a checkout to be placed later, at the pace the sagas keep up with. The cart is priced now, so the
 * buyer gets the prices they saw however long the wait is.
 */
@Injectable()
export class QueueCheckoutUseCase {
  private readonly lifetimeMs: number;
  private readonly limits: IntakeLimits;

  constructor(
    @Inject(CHECKOUT_INTAKE_REPOSITORY) private readonly intakes: CheckoutIntakeRepositoryPort,
    private readonly cart: CheckoutCart,
    private readonly gate: CheckoutStockGate,
    @Inject(CHECKOUT_RATE_LIMIT) private readonly rateLimit: CheckoutRateLimitPort,
    @Inject(ID_GENERATOR) private readonly idGenerator: IdGeneratorPort,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
    const { maxWaitSec, maxPerNetwork } = config.getOrThrow<CheckoutIntakeConfig>('checkoutIntake');
    const { admitPerSec } = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga');
    this.lifetimeMs = maxWaitSec * 1000 + EXPIRY_SLACK_MS;
    this.limits = {
      queued: admitPerSec * maxWaitSec,
      perNetwork: maxPerNetwork,
      perUser: MAX_PENDING_ORDERS_PER_USER,
    };
  }

  async execute({ userId, idempotencyKey, clientNetwork }: QueueCheckoutInput): Promise<RequestKeyTarget> {
    // A request sent twice competes with itself: the first may have taken the place that the second is refused.
    const alreadyAccepted = () => this.intakes.findByKey(userId, idempotencyKey);

    // Before the cart is read: a full queue has to refuse for less than it costs to accept.
    const early = refusalOf(await this.intakes.occupancy(userId, clientNetwork), this.limits);
    if (early) {
      const target = await alreadyAccepted();
      if (target) return target;
      throw this.refuse(early, userId);
    }

    const draft = await this.cart.toDraft(userId);
    const [id, orderId] = await this.idGenerator.mint(2);
    // In shadow the gate is not asked: its audit compares an answer with a Try that follows at once.
    if (this.gate.enforced) {
      const decision = await this.gate.admit(orderId, draft, this.lifetimeMs);
      if (decision === 'SOLD_OUT' || decision === 'USER_LIMIT') {
        const target = await alreadyAccepted();
        if (target) return target;
        throw decision === 'SOLD_OUT' ? new ConflictException('Insufficient stock') : this.refuse('USER_LIMIT', userId);
      }
    }

    let accepted = false;
    try {
      const createdAt = new Date();
      const result = await this.intakes.accept(
        {
          id,
          userId,
          idempotencyKey,
          orderId,
          currency: draft.currency,
          lines: toIntakeLines(draft),
          createdAt,
          expiresAt: new Date(createdAt.getTime() + this.lifetimeMs),
        },
        clientNetwork,
        this.limits,
      );
      if (result.kind === 'key-taken') return result.target;
      if (result.kind === 'refused') throw this.refuse(result.reason, userId);
      accepted = true;
      return { kind: 'queued', intake: result.intake, ahead: result.ahead };
    } finally {
      if (!accepted && this.gate.enforced) await this.gate.cancel(orderId);
    }
  }

  private refuse(reason: IntakeRefusal, userId: string): Error {
    switch (reason) {
      case 'USER_LIMIT':
        this.logger.warn({ userId }, 'queued checkout refused: too many pending orders');
        return tooManyPendingOrders();
      case 'NETWORK_LIMIT':
        this.metrics.recordRateLimitRejection('checkout_network', '/orders');
        return new HttpException(
          'Too many checkouts are waiting from this network, retry later',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      case 'QUEUE_FULL':
        this.rateLimit.recordRefusal('queue');
        return new CheckoutOverloadedError();
    }
  }
}

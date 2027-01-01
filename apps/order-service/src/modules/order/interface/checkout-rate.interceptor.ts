import { CallHandler, ExecutionContext, Inject, Injectable, NestInterceptor } from '@nestjs/common';
import type { Observable } from 'rxjs';
import type { AuthenticatedUser } from '@jcool/platform/rbac';
import { CheckoutOverloadedError } from '../application/checkout-unavailable.error';
import { CHECKOUT_RATE_LIMIT, type CheckoutRateLimitPort } from '../application/ports/checkout-rate-limit.port';
import {
  IDEMPOTENCY_STORE,
  userIdempotencyScope,
  type IdempotencyStorePort,
} from '../application/ports/idempotency-store.port';
import { ORDER_REPOSITORY, type OrderRepositoryPort } from '../application/ports/order-repository.port';
import type { IdempotentRequest } from './require-idempotency-key.guard';

/**
 * Refuses a new order while the checkout rate is spent. It has to run before the IdempotencyInterceptor:
 * a claimed and dropped key is two commits in Postgres, and refusals come fastest when it is busiest.
 * A key that was seen before passes, since its order may exist already. Only a look: the turn is spent
 * where the order is written, so a checkout that cannot become an order costs other buyers nothing.
 */
@Injectable()
export class CheckoutRateInterceptor implements NestInterceptor {
  constructor(
    @Inject(CHECKOUT_RATE_LIMIT) private readonly rateLimit: CheckoutRateLimitPort,
    @Inject(IDEMPOTENCY_STORE) private readonly idempotencyStore: IdempotencyStorePort,
    @Inject(ORDER_REPOSITORY) private readonly orderRepo: OrderRepositoryPort,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const { user, idempotencyKey } = context
      .switchToHttp()
      .getRequest<IdempotentRequest & { user?: AuthenticatedUser }>();
    if (!user || !idempotencyKey || (await this.rateLimit.hasRoom())) return next.handle();

    const seen =
      (await this.idempotencyStore.findByScopeAndKey(userIdempotencyScope(user.userId), idempotencyKey)) ??
      (await this.orderRepo.findByIdempotencyKey(user.userId, idempotencyKey));
    if (seen) return next.handle();

    this.rateLimit.recordRefusal();
    throw new CheckoutOverloadedError();
  }
}

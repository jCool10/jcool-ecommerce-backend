import { CallHandler, ExecutionContext, HttpStatus, Injectable, NestInterceptor } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { type Observable, of } from 'rxjs';
import { clientNetwork } from '@jcool/kernel';
import type { AuthenticatedUser } from '@jcool/platform/rbac';
import type { CheckoutIntakeConfig } from '../../../config/checkout-intake.config';
import { CheckoutIntakeQueryService } from '../application/checkout-intake-query.service';
import { QueueCheckoutUseCase } from '../application/use-cases';
import { CheckoutIntakeResponseDto } from './dto/checkout-intake-response.dto';
import { RESPOND_ASYNC, prefersAsync } from './prefer-async';
import type { IdempotentRequest } from './require-idempotency-key.guard';

/**
 * Answers 202 for a checkout that is queued, and queues a new one when the client asks for it. First of
 * the checkout's interceptors: a key in the queue belongs to its queued checkout whichever way it is
 * sent again and even with the queue turned off, so the synchronous path must never claim it.
 */
@Injectable()
export class CheckoutIntakeInterceptor implements NestInterceptor {
  private readonly enabled: boolean;

  constructor(
    private readonly intakes: CheckoutIntakeQueryService,
    private readonly queueCheckout: QueueCheckoutUseCase,
    config: ConfigService,
  ) {
    this.enabled = config.getOrThrow<CheckoutIntakeConfig>('checkoutIntake').enabled;
  }

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const { user, idempotencyKey, headers, ip } = http.getRequest<IdempotentRequest & { user?: AuthenticatedUser }>();
    if (!user || !idempotencyKey) return next.handle();

    const async = this.enabled && prefersAsync(headers);
    let target = await this.intakes.findByKey(user.userId, idempotencyKey);
    if (!target && async) {
      target = await this.queueCheckout.execute({
        userId: user.userId,
        idempotencyKey,
        clientNetwork: ip ? clientNetwork(ip) : null,
      });
    }
    // An order placed while its buyer waited answers as it did then, so an async repeat gets its 201.
    if (target?.kind !== 'queued') return next.handle();

    const response = http.getResponse<Response>();
    if (async) response.setHeader('Preference-Applied', RESPOND_ASYNC);
    response
      .status(HttpStatus.ACCEPTED)
      .setHeader('Location', `/orders/checkouts/${target.intake.id}`)
      .json(CheckoutIntakeResponseDto.fromView(await this.intakes.toView(target.intake, target.ahead)));
    return of(undefined);
  }
}

import { type ArgumentsHost, Catch, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { ApiServiceUnavailableResponse } from '@nestjs/swagger';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
import { HttpExceptionFilter } from '@jcool/platform/interface';
import { getCorrelationId } from '@jcool/platform/observability';
import type { CheckoutSagaConfig } from '../../../config/checkout-saga.config';
import {
  CheckoutOverloadedError,
  CheckoutReadUnavailableError,
  CheckoutUnavailableError,
} from '../application/checkout-unavailable.error';
import { checkoutOverloadedBody } from './checkout-overloaded.body';

export const ApiCheckoutUnavailableResponse = (description: string) =>
  ApiServiceUnavailableResponse({
    description,
    headers: { 'Retry-After': { description: 'Seconds to wait before retrying', schema: { type: 'integer' } } },
  });

/** 503 + Retry-After for a checkout or cancel without a definite answer; envelope and logging stay the global filter's. */
@Catch(CheckoutUnavailableError, CheckoutReadUnavailableError, CheckoutOverloadedError)
@Injectable()
export class CheckoutUnavailableFilter extends HttpExceptionFilter {
  private readonly retryAfter: string;

  constructor(
    logger: PinoLogger,
    private readonly requestContext: ClsService,
    config: ConfigService,
  ) {
    super(logger, requestContext, config);
    this.retryAfter = String(config.getOrThrow<CheckoutSagaConfig>('checkoutSaga').retryAfterSec);
  }

  override catch(
    exception: CheckoutUnavailableError | CheckoutReadUnavailableError | CheckoutOverloadedError,
    host: ArgumentsHost,
  ): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    response.setHeader('Retry-After', this.retryAfter);
    if (exception instanceof CheckoutOverloadedError) {
      // Refused on purpose, and already counted: an error line and a Sentry event for each would bury the real ones.
      response
        .status(503)
        .json(checkoutOverloadedBody(http.getRequest<Request>().url, getCorrelationId(this.requestContext)));
      return;
    }
    super.catch(new ServiceUnavailableException(undefined, { cause: exception }), host);
  }
}

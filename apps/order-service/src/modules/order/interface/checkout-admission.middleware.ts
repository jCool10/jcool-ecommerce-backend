import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import type { NextFunction, Request, Response } from 'express';
import { PinoLogger } from 'nestjs-pino';
import type { Counter } from 'prom-client';
import { createLogSampler } from '@jcool/platform/observability';
import { InFlightSlots } from '@jcool/platform/resilience';
import type { CheckoutSagaConfig } from '../../../config/checkout-saga.config';
import { CHECKOUT_ADMISSION_REFUSED_TOTAL } from '../checkout-admission.metric';
import { checkoutOverloadedBody } from './checkout-overloaded.body';

const LOG_CONTEXT = 'CheckoutAdmission';
const LOG_SAMPLE_WINDOW_MS = 10_000;
const CHECKOUT_PATH = /^\/orders\/?$/i;

/**
 * Admits at most `maxInFlight` checkouts at once; 0 turns the limit off. A checkout waits seconds for
 * its saga when the saga is behind, so without a limit of their own they take every slot of the process
 * from payments and reads, and hold stock for buyers whose wait has already run out.
 * A middleware, not a guard: an exception would log an error and report to Sentry for every refusal.
 */
@Injectable()
export class CheckoutAdmissionMiddleware {
  private readonly slots: InFlightSlots;
  private readonly maxInFlight: number;
  private readonly retryAfter: string;
  private readonly shouldLog = createLogSampler(LOG_SAMPLE_WINDOW_MS);

  constructor(
    config: ConfigService,
    @InjectMetric(CHECKOUT_ADMISSION_REFUSED_TOTAL) private readonly refused: Counter<string>,
    private readonly logger: PinoLogger,
  ) {
    const { maxInFlight, retryAfterSec } = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga');
    this.maxInFlight = maxInFlight;
    this.slots = new InFlightSlots(maxInFlight);
    this.retryAfter = String(retryAfterSec);
    logger.setContext(LOG_CONTEXT);
  }

  readonly handle = (req: Request, res: Response, next: NextFunction): void => {
    if (this.maxInFlight === 0 || req.method !== 'POST' || !CHECKOUT_PATH.test(req.path)) {
      next();
      return;
    }
    if (!this.slots.tryTake(res)) {
      this.refuse(req, res);
      return;
    }
    next();
  };

  private refuse(req: Request, res: Response): void {
    this.refused.inc({ limit: 'in_flight' });
    if (this.shouldLog('refused')) {
      this.logger.warn(
        { inFlight: this.slots.inUse, maxInFlight: this.maxInFlight },
        'refusing checkouts over the limit',
      );
    }
    res.setHeader('Retry-After', this.retryAfter);
    res.status(503).json(checkoutOverloadedBody(req.url));
  }
}

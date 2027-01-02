import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import type { NextFunction, Request, Response } from 'express';
import { PinoLogger } from 'nestjs-pino';
import type { Counter } from 'prom-client';
import { createLogSampler } from '@jcool/platform/observability';
import { InFlightSlots } from '@jcool/platform/resilience';
import type { CheckoutIntakeConfig } from '../../../config/checkout-intake.config';
import type { CheckoutSagaConfig } from '../../../config/checkout-saga.config';
import { CHECKOUT_ADMISSION_REFUSED_TOTAL } from '../checkout-admission.metric';
import { checkoutOverloadedBody } from './checkout-overloaded.body';
import { prefersAsync } from './prefer-async';

const LOG_CONTEXT = 'CheckoutAdmission';
const LOG_SAMPLE_WINDOW_MS = 10_000;
const CHECKOUT_PATH = /^\/orders\/?$/i;

interface Lane {
  limit: 'in_flight' | 'intake_in_flight';
  maxInFlight: number;
  slots: InFlightSlots;
}

const laneOf = (limit: Lane['limit'], maxInFlight: number): Lane => ({
  limit,
  maxInFlight,
  slots: new InFlightSlots(maxInFlight),
});

/**
 * Admits at most `maxInFlight` checkouts at once; 0 turns the limit off. A checkout waits seconds for
 * its saga when the saga is behind, so without a limit of their own they take every slot of the process
 * from payments and reads, and hold stock for buyers whose wait has already run out. Checkouts to be
 * queued have slots of their own: they take milliseconds, and must get in when the others are stuck.
 * A middleware, not a guard: an exception would log an error and report to Sentry for every refusal.
 */
@Injectable()
export class CheckoutAdmissionMiddleware {
  private readonly waiting: Lane;
  private readonly queued: Lane;
  private readonly retryAfter: string;
  private readonly shouldLog = createLogSampler(LOG_SAMPLE_WINDOW_MS);

  constructor(
    config: ConfigService,
    @InjectMetric(CHECKOUT_ADMISSION_REFUSED_TOTAL) private readonly refused: Counter<string>,
    private readonly logger: PinoLogger,
  ) {
    const { maxInFlight, retryAfterSec } = config.getOrThrow<CheckoutSagaConfig>('checkoutSaga');
    const intake = config.getOrThrow<CheckoutIntakeConfig>('checkoutIntake');
    this.waiting = laneOf('in_flight', maxInFlight);
    this.queued = intake.enabled ? laneOf('intake_in_flight', intake.maxInFlight) : this.waiting;
    this.retryAfter = String(retryAfterSec);
    logger.setContext(LOG_CONTEXT);
  }

  readonly handle = (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== 'POST' || !CHECKOUT_PATH.test(req.path)) {
      next();
      return;
    }
    const lane = prefersAsync(req.headers) ? this.queued : this.waiting;
    if (lane.maxInFlight > 0 && !lane.slots.tryTake(res)) {
      this.refuse(lane, req, res);
      return;
    }
    next();
  };

  private refuse({ limit, slots, maxInFlight }: Lane, req: Request, res: Response): void {
    this.refused.inc({ limit });
    if (this.shouldLog(limit)) {
      this.logger.warn({ limit, inFlight: slots.inUse, maxInFlight }, 'refusing checkouts over the limit');
    }
    res.setHeader('Retry-After', this.retryAfter);
    res.status(503).json(checkoutOverloadedBody(req.url));
  }
}

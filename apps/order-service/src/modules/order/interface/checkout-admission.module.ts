import { Module } from '@nestjs/common';
import { CHECKOUT_ADMISSION_METRIC_PROVIDER } from '../checkout-admission.metric';
import { CheckoutAdmissionMiddleware } from './checkout-admission.middleware';

/** Mounted in `configureApp`, right behind the process-wide load shedding. */
@Module({
  providers: [CheckoutAdmissionMiddleware, CHECKOUT_ADMISSION_METRIC_PROVIDER],
  exports: [CheckoutAdmissionMiddleware, CHECKOUT_ADMISSION_METRIC_PROVIDER],
})
export class CheckoutAdmissionModule {}

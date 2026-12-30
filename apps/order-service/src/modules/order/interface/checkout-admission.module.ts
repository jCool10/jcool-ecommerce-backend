import { Module } from '@nestjs/common';
import { CHECKOUT_ADMISSION_METRIC_PROVIDER, CheckoutAdmissionMiddleware } from './checkout-admission.middleware';

/** Mounted in `configureApp`, right behind the process-wide load shedding. */
@Module({
  providers: [CheckoutAdmissionMiddleware, CHECKOUT_ADMISSION_METRIC_PROVIDER],
  exports: [CheckoutAdmissionMiddleware],
})
export class CheckoutAdmissionModule {}

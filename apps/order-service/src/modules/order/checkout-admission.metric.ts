import { makeCounterProvider } from '@willsoto/nestjs-prometheus';

export const CHECKOUT_ADMISSION_REFUSED_TOTAL = 'checkout_admission_refused_total';

export const CHECKOUT_ADMISSION_METRIC_PROVIDER = makeCounterProvider({
  name: CHECKOUT_ADMISSION_REFUSED_TOTAL,
  help: 'Checkouts answered 503 to protect the service, by the limit that refused them: in_flight (CHECKOUT_MAX_IN_FLIGHT others were waiting), intake_in_flight (CHECKOUT_INTAKE_MAX_IN_FLIGHT others were being queued), rate (CHECKOUT_ADMIT_PER_SEC was spent) or queue (it was full, or others were queued and this one wanted its answer at once).',
  labelNames: ['limit'],
});

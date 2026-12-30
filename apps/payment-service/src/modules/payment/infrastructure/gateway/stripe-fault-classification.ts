import Stripe from 'stripe';
import { PaymentGatewayError } from '../../application/ports/payment-gateway.port';

/**
 * A 4xx is Stripe answering — a rejected amount, a stale handle, a key we got wrong — and answering
 * means the service is up. Counted against the breaker, a run of unpayable orders would open the
 * circuit on a working gateway and take checkout down for everyone else. 429 is the exception: it is
 * Stripe asking us to send less, which is what an open circuit does. A transport failure carries no
 * status at all and is the plainest outage signal there is — hence the default.
 */
export function isStripeUnavailable(error: unknown): boolean {
  const cause = error instanceof PaymentGatewayError ? error.cause : error;
  if (!(cause instanceof Stripe.errors.StripeError)) {
    return true;
  }
  const status = cause.statusCode;
  return status === undefined || status === 429 || status >= 500;
}

/**
 * Matched on status and error class only — Stripe publishes no error code for this refusal and commits
 * to no wording, and the expire call sends no body, so a 400 from it is a state refusal. It says the
 * session is not open; it does NOT say whether money moved — only reading it back tells those apart.
 */
export function isSessionNotOpen(error: unknown): boolean {
  const cause = error instanceof PaymentGatewayError ? error.cause : error;
  return cause instanceof Stripe.errors.StripeInvalidRequestError && cause.statusCode === 400;
}

/**
 * The capture/void call may or may not have been applied, and Stripe keeps this answer under the
 * idempotency key. Only reading the PaymentIntent back says which.
 */
export function isStripeServerError(error: unknown): boolean {
  return error instanceof Stripe.errors.StripeError && (error.statusCode ?? 0) >= 500;
}

/** Stripe refused because the intent had already moved on (captured, canceled, lapsed). */
export function isUnexpectedIntentState(error: unknown): boolean {
  return hasStripeCode(error, 'payment_intent_unexpected_state');
}

const CHARGE_REFUSALS = ['amount_too_small', 'amount_too_large', 'invalid_charge_amount'];

/**
 * The code of a refusal of the charge itself, which no retry changes; null for anything else. Every
 * other 4xx is the shop's own mistake (a key, a URL) and must keep reading as an outage.
 */
export function chargeRefusalOf(error: unknown): string | null {
  if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) return null;
  if (error.code !== undefined && CHARGE_REFUSALS.includes(error.code)) return error.code;
  return error.param?.endsWith('[unit_amount]') ? (error.code ?? 'amount_rejected') : null;
}

/** Another request under the same key, or on the same charge, is still running: it may yet land. */
export function isStripeRequestInFlight(error: unknown): boolean {
  return hasStripeCode(error, 'idempotency_key_in_use', 'lock_timeout');
}

export function hasStripeCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Stripe.errors.StripeError && error.code !== undefined && codes.includes(error.code);
}

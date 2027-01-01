/** The checkout could not get a definite answer in time. The order filter turns it into 503 + Retry-After. */
export class CheckoutUnavailableError extends Error {
  constructor(
    public readonly orderId: string,
    reason: string,
    options?: { cause?: unknown },
  ) {
    super(`Checkout for order ${orderId} unavailable: ${reason}`, options);
    this.name = 'CheckoutUnavailableError';
  }
}

/** New orders arrive faster than the sagas can settle them. Nothing was written, so the same key can be sent again. */
export class CheckoutOverloadedError extends Error {
  constructor() {
    super('Checkout is over its admission rate');
    this.name = 'CheckoutOverloadedError';
  }
}

/** The cart or the catalog could not be read, so nothing was written; the same 503 + Retry-After. */
export class CheckoutReadUnavailableError extends Error {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`Checkout read unavailable: ${reason}`, options);
    this.name = 'CheckoutReadUnavailableError';
  }
}

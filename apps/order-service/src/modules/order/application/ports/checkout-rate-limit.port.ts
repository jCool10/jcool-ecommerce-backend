export const CHECKOUT_RATE_LIMIT = Symbol('CHECKOUT_RATE_LIMIT');

export type CheckoutRefusal = 'rate' | 'queue';

/** One budget of new orders for every replica. */
export interface CheckoutRateLimitPort {
  /** Whether a new order may start now. Spends and counts nothing: the caller may still let it through. */
  hasRoom(): Promise<boolean>;
  /**
   * Takes one turn for an order about to be written. Never refuses: a checkout turned away this late has
   * cost as much as an order, so one that saw room goes through, and the next ones wait the longer.
   */
  spend(): Promise<void>;
  /** Waits up to `waitMs` for a turn and takes it, or answers false. For a checkout that is free to wait. */
  takeTurn(waitMs: number): Promise<boolean>;
  /** Counts a checkout turned away, by the rate itself or because the queue of those waiting for it is full. */
  recordRefusal(by: CheckoutRefusal): void;
}

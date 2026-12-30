export const STOCK_GATE = Symbol('STOCK_GATE');

/** `UNAVAILABLE`: the gate is off or did not answer. The checkout goes on and the Try decides. */
export type StockGateDecision = 'ADMITTED' | 'SOLD_OUT' | 'USER_LIMIT' | 'UNAVAILABLE';

export interface StockGateAdmission {
  orderId: string;
  userId: string;
  lines: { skuId: string; quantity: number }[];
  /** Orders of this user that may hold a place at once. */
  userLimit: number;
  /** How long the place lasts if neither the Try nor a cancel ends it. */
  holdMs: number;
  /** Have the inventory-service check a refusal against its database and count whether it was right. */
  audit: boolean;
}

/**
 * A filter in front of the saga: it keeps a place for an order until its Try, so a sold-out checkout ends
 * before it writes anything. Neither call rejects; a gate that is down must not stop a sale.
 */
export interface StockGatePort {
  admit(admission: StockGateAdmission): Promise<StockGateDecision>;

  /** Gives back the place of an order that holds no stock. Harmless when it has none. */
  cancel(orderId: string): Promise<void>;
}

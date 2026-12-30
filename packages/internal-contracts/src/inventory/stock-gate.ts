import { isOneOf, isRecord } from '../common/body-guards';
import { STOCK_PREFIX } from './availability';
import type { ReservationLineBody } from './types';

export const STOCK_GATE_PREFIX = `${STOCK_PREFIX}/gate`;

export const stockGateRoutes = {
  admit: `/${STOCK_GATE_PREFIX}/admit`,
  cancel: `/${STOCK_GATE_PREFIX}/cancel`,
};

/**
 * `UNAVAILABLE` is the gate switched off or without its Redis: go ahead, the Try decides. The gate only
 * filters, so an `ADMITTED` order can still find the stock gone.
 */
export const STOCK_GATE_DECISIONS = ['ADMITTED', 'SOLD_OUT', 'USER_LIMIT', 'UNAVAILABLE'] as const;
export type StockGateDecision = (typeof STOCK_GATE_DECISIONS)[number];

export const MIN_GATE_HOLD_MS = 1_000;
export const MAX_GATE_HOLD_MS = 120_000;

export interface GateAdmitBody {
  orderId: string;
  userId: string;
  /** At most one line per variant. */
  lines: ReservationLineBody[];
  /** Other orders of this user that may hold a place at once. */
  userLimit: number;
  /** How long the place lasts if neither the Try nor a cancel ends it. */
  holdMs: number;
  /** Check a `SOLD_OUT` against the database and count whether it was right. Costs the read the gate saves. */
  audit?: boolean;
}

export interface GateAdmitResponse {
  decision: StockGateDecision;
  /** The variants short of stock; empty unless `SOLD_OUT`. */
  soldOut: string[];
}

/** Answered 204, whether or not the order had a place. */
export interface GateCancelBody {
  orderId: string;
}

const isStockGateDecision = isOneOf(STOCK_GATE_DECISIONS);

export function isGateAdmitResponse(body: unknown): body is GateAdmitResponse {
  return (
    isRecord(body) &&
    isStockGateDecision(body.decision) &&
    Array.isArray(body.soldOut) &&
    body.soldOut.every((variantId) => typeof variantId === 'string')
  );
}

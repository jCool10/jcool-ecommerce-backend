import type { ReservationLine } from '../public/inventory-participant.port';
import type { StockStamp } from './stock-repository.port';

export const STOCK_GATE = Symbol('STOCK_GATE');

export interface GateAdmission {
  orderId: string;
  userId: string;
  lines: ReservationLine[];
  userLimit: number;
  holdMs: number;
}

export interface ShortVariant {
  variantId: string;
  /** Units other orders had places for when the gate refused. */
  placed: number;
}

export type GateAnswer =
  | { decision: 'ADMITTED' | 'USER_LIMIT' }
  | { decision: 'SOLD_OUT'; short: ShortVariant[] }
  /** The variants whose level the gate does not have. */
  | { decision: 'UNKNOWN'; variantIds: string[] };

export interface GateSettlement {
  /** The order whose place these levels replace. */
  orderId?: string;
  levels: StockStamp[];
  /** Variants with no stock row, remembered for a short while. */
  absent?: string[];
  /** Update what the gate already has; never add a variant or prolong its life. */
  onlyKnown?: boolean;
}

/** A copy of the stock levels plus the orders on their way to a Try. Every method rejects when it cannot answer. */
export interface StockGatePort {
  /** All lines get a place or none does. An order that already has one is asked about afresh. */
  admit(admission: GateAdmission): Promise<GateAnswer>;

  /** Gives the order's place up; levels stay as they are. */
  cancel(orderId: string): Promise<void>;

  /** Ends the order's place and stores each level unless a newer one is there, in one step. */
  settle(settlement: GateSettlement): Promise<void>;

  unknownAmong(variantIds: string[]): Promise<string[]>;

  /** The gate's copies as they stand; a variant it has no level for is left out. */
  levelsOf(variantIds: string[]): Promise<StockStamp[]>;

  knownVariants(): Promise<string[]>;
}

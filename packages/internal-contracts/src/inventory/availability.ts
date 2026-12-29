import { isOneOf, isRecord } from '../common/body-guards';

export const STOCK_PREFIX = 'internal/v1/stock';

export const stockRoutes = {
  availability: `/${STOCK_PREFIX}/availability`,
};

export const MAX_AVAILABILITY_BATCH = 100;

/** A level, never a count: a count would let anyone who polls it work out what the shop sells. */
export const STOCK_AVAILABILITIES = ['IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK'] as const;
export type StockAvailability = (typeof STOCK_AVAILABILITIES)[number];

export interface AvailabilityBody {
  /** 1 to `MAX_AVAILABILITY_BATCH`. */
  variantIds: string[];
}

export interface AvailabilityResponse {
  /** Every id asked for is a key; a variant with no stock row is `OUT_OF_STOCK`. */
  levels: Record<string, StockAvailability>;
}

const isStockAvailability = isOneOf(STOCK_AVAILABILITIES);

export function isAvailabilityResponse(body: unknown): body is AvailabilityResponse {
  return isRecord(body) && isRecord(body.levels) && Object.values(body.levels).every(isStockAvailability);
}

/** The levels, or undefined when the body is malformed or leaves out a variant that was asked for. */
export function availabilityOf(
  body: unknown,
  variantIds: readonly string[],
): Map<string, StockAvailability> | undefined {
  if (!isAvailabilityResponse(body)) return undefined;
  const { levels } = body;
  if (!variantIds.every((variantId) => Object.hasOwn(levels, variantId))) return undefined;
  return new Map(variantIds.map((variantId) => [variantId, levels[variantId]]));
}

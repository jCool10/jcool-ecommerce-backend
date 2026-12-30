/**
 * The one currency the shop sells in. Prices are written and read in it alone: a price stored in any
 * other would show on the product page and then fail checkout as unpriced. Must match the schema
 * default of `prices.currency`.
 */
export const SALE_CURRENCY = 'VND';

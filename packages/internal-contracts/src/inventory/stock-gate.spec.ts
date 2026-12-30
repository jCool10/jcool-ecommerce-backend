import { STOCK_GATE_DECISIONS, isGateAdmitResponse, stockGateRoutes } from './stock-gate';

describe('stock gate answers', () => {
  it('names the routes', () => {
    expect(stockGateRoutes).toEqual({
      admit: '/internal/v1/stock/gate/admit',
      cancel: '/internal/v1/stock/gate/cancel',
    });
  });

  it.each(STOCK_GATE_DECISIONS)('accepts %s as a decision', (decision) => {
    expect(isGateAdmitResponse({ decision, soldOut: [] })).toBe(true);
  });

  it.each([
    null,
    {},
    { decision: 'ADMITTED' },
    { decision: 'MAYBE', soldOut: [] },
    { decision: 'SOLD_OUT', soldOut: [7] },
    { decision: 'SOLD_OUT', soldOut: '1' },
  ])('refuses %j', (body) => {
    expect(isGateAdmitResponse(body)).toBe(false);
  });
});

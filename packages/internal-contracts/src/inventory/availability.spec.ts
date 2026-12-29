import { STOCK_AVAILABILITIES, availabilityOf, isAvailabilityResponse, stockRoutes } from './availability';

describe('availability answers', () => {
  it('names the route', () => {
    expect(stockRoutes.availability).toBe('/internal/v1/stock/availability');
  });

  it.each(STOCK_AVAILABILITIES)('accepts %s as a level', (level) => {
    expect(isAvailabilityResponse({ levels: { '1': level } })).toBe(true);
  });

  it.each([null, {}, { levels: null }, { levels: [] }, { levels: { '1': 'UNKNOWN' } }, { levels: { '1': 7 } }])(
    'refuses %j',
    (body) => {
      expect(isAvailabilityResponse(body)).toBe(false);
    },
  );

  it('reads levels only when every variant asked for is answered', () => {
    const body = { levels: { '1': 'IN_STOCK', '2': 'OUT_OF_STOCK', '9': 'LOW_STOCK' } };

    expect(availabilityOf(body, ['1', '2'])).toEqual(
      new Map([
        ['1', 'IN_STOCK'],
        ['2', 'OUT_OF_STOCK'],
      ]),
    );
    expect(availabilityOf(body, ['1', '3'])).toBeUndefined();
    expect(availabilityOf({ message: 'Bad Gateway' }, ['1'])).toBeUndefined();
  });
});

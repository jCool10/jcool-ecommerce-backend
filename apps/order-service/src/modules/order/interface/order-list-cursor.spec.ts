import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  MAX_ORDER_LIST_CURSOR_LENGTH,
  decodeOrderListCursor,
  encodeOrderListCursor,
  toOrderListQuery,
} from './order-list-cursor';

const CURSOR = { createdAt: '2026-12-16T05:51:54.208123Z', id: '137465797020397179' };
const MAX_ID = '9223372036854775807';

const encodeRaw = (payload: unknown): string => Buffer.from(JSON.stringify(payload)).toString('base64url');

function rejectionOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return (error as BadRequestException).getResponse();
  }
  throw new Error('expected a 400');
}

describe('order list cursor', () => {
  it('round-trips the microsecond text and the id exactly', () => {
    const raw = encodeOrderListCursor(CURSOR);

    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeOrderListCursor(raw)).toEqual(CURSOR);
  });

  it('keeps two stamps one microsecond apart in the same millisecond distinct', () => {
    const earlier = { ...CURSOR, createdAt: '2026-12-16T05:51:54.208122Z' };

    expect(decodeOrderListCursor(encodeOrderListCursor(earlier)).createdAt).toBe('2026-12-16T05:51:54.208122Z');
  });

  it('stays within the length limit for the widest id and stamp', () => {
    const raw = encodeOrderListCursor({ createdAt: '9999-12-31T23:59:59.999999Z', id: MAX_ID });

    expect(raw.length).toBeLessThanOrEqual(MAX_ORDER_LIST_CURSOR_LENGTH);
  });

  it.each([
    ['an empty string', ''],
    ['characters outside base64url', 'abc+/='],
    ['base64url that is not JSON', Buffer.from('not json').toString('base64url')],
    ['a JSON array', encodeRaw([CURSOR.createdAt, CURSOR.id])],
    ['a JSON null', encodeRaw(null)],
    ['a payload without the id', encodeRaw({ c: CURSOR.createdAt })],
    ['a stamp cut to milliseconds', encodeRaw({ c: '2026-12-16T05:51:54.208Z', i: CURSOR.id })],
    ['a stamp with an offset instead of Z', encodeRaw({ c: '2026-12-16T05:51:54.208123+07:00', i: CURSOR.id })],
    ['a day the month does not have', encodeRaw({ c: '2026-02-30T05:51:54.208123Z', i: CURSOR.id })],
    ['hour 24', encodeRaw({ c: '2026-12-16T24:00:00.000000Z', i: CURSOR.id })],
    ['year 0026, which Date.UTC reads as 1926', encodeRaw({ c: '0026-12-16T05:51:54.208123Z', i: CURSOR.id })],
    ['an id as a JSON number', encodeRaw({ c: CURSOR.createdAt, i: 137465797020397 })],
    ['an id below the routable range', encodeRaw({ c: CURSOR.createdAt, i: '42' })],
    ['an id with a leading zero', encodeRaw({ c: CURSOR.createdAt, i: `0${CURSOR.id}` })],
    ['an id past bigint', encodeRaw({ c: CURSOR.createdAt, i: '9223372036854775808' })],
    ['an oversize value', 'A'.repeat(MAX_ORDER_LIST_CURSOR_LENGTH + 1)],
  ])('answers 400 INVALID_CURSOR for %s', (_case, raw) => {
    expect(rejectionOf(() => decodeOrderListCursor(raw))).toMatchObject({ code: 'INVALID_CURSOR' });
  });

  describe('toOrderListQuery', () => {
    it('reads page 1 when neither page nor cursor is sent', () => {
      expect(toOrderListQuery({ pageSize: 20 })).toEqual({ page: 1, pageSize: 20 });
    });

    it('keeps an explicit page in page mode', () => {
      expect(toOrderListQuery({ page: 3, pageSize: 20 })).toEqual({ page: 3, pageSize: 20 });
    });

    it('switches to keyset mode on a cursor', () => {
      expect(toOrderListQuery({ cursor: encodeOrderListCursor(CURSOR), pageSize: 5 })).toEqual({
        after: CURSOR,
        pageSize: 5,
      });
    });

    it('answers 400 CURSOR_WITH_PAGE when both are sent, page 1 included', () => {
      const cursor = encodeOrderListCursor(CURSOR);

      expect(rejectionOf(() => toOrderListQuery({ cursor, page: 1, pageSize: 20 }))).toMatchObject({
        code: 'CURSOR_WITH_PAGE',
      });
    });

    it('checks the pairing before the cursor, so a bad cursor with a page still says CURSOR_WITH_PAGE', () => {
      expect(rejectionOf(() => toOrderListQuery({ cursor: '!!', page: 2, pageSize: 20 }))).toMatchObject({
        code: 'CURSOR_WITH_PAGE',
      });
    });
  });
});

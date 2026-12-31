import { BadRequestException } from '@nestjs/common';
import { parseEntityId } from '@jcool/kernel';
import type { OrderListCursor, OrderListQuery } from '../application/ports/order-repository.port';

export const MAX_ORDER_LIST_CURSOR_LENGTH = 200;

/** The route description both order lists publish. */
export const ORDER_LIST_MODES =
  'Newest first. Page mode (`page`, 1 when omitted) counts the matches and fills `total`, `page` and `totalPages`. Cursor mode (`cursor` = a previous `nextCursor`) runs no count, so those three are null there, and costs the same at any depth. Both modes return `nextCursor`, null on the last page.';

const BASE64URL = /^[A-Za-z0-9_-]+$/;
// The text `to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` renders.
const UTC_MICROS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/;

interface CursorPayload {
  c: string;
  i: string;
}

export function encodeOrderListCursor({ createdAt, id }: OrderListCursor): string {
  const payload: CursorPayload = { c: createdAt, i: id };
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

/** Throws `400 INVALID_CURSOR` for anything this API would not have issued. */
export function decodeOrderListCursor(raw: string): OrderListCursor {
  const cursor = parseCursor(raw);
  if (!cursor) {
    throw new BadRequestException({ code: 'INVALID_CURSOR', reason: 'cursor is not one this API issued' });
  }
  return cursor;
}

/** `page` is undefined unless the client sent it, so page 1 sent beside a cursor is still refused. */
export function toOrderListQuery({
  cursor,
  page,
  pageSize,
}: {
  cursor?: string;
  page?: number;
  pageSize: number;
}): OrderListQuery {
  if (cursor === undefined) {
    return { page: page ?? 1, pageSize };
  }
  if (page !== undefined) {
    throw new BadRequestException({ code: 'CURSOR_WITH_PAGE', reason: 'send either cursor or page, not both' });
  }
  return { after: decodeOrderListCursor(cursor), pageSize };
}

function parseCursor(raw: string): OrderListCursor | null {
  if (raw.length === 0 || raw.length > MAX_ORDER_LIST_CURSOR_LENGTH || !BASE64URL.test(raw)) {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const { c, i } = payload as Partial<Record<keyof CursorPayload, unknown>>;
  // Both reach Postgres as casts, so anything it would refuse must stop here as a 400, not a 500.
  const id = parseEntityId(i);
  if (typeof c !== 'string' || !isUtcMicros(c) || id === null) {
    return null;
  }
  return { createdAt: c, id };
}

function isUtcMicros(text: string): boolean {
  const match = UTC_MICROS.exec(text);
  if (!match) {
    return false;
  }
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  // Date.UTC reads years 0–99 as 19xx, and rolls an impossible field into the next one; reading the
  // fields back catches both.
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    year >= 1970 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  );
}

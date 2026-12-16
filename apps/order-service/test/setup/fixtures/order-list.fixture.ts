import type { Pool } from 'pg';
import type request from 'supertest';
import { expect } from 'vitest';
import { testId } from '../id-service-stub';

export interface OrderRowSeed {
  userId: string;
  /** timestamptz text with microseconds, e.g. from `stampAt`. */
  createdAt: string;
  status?: string;
}

export interface SeededOrderRow extends Required<OrderRowSeed> {
  id: string;
}

interface OrderListBody {
  items: { id: string }[];
  total: number | null;
  page: number | null;
  pageSize: number;
  totalPages: number | null;
  nextCursor: string | null;
}

const BASE_MS = Date.UTC(2026, 11, 1, 10, 0, 0);
// Far past any list a spec builds; a cursor that never reaches null fails the walk instead of hanging it.
const MAX_PAGES = 100;

/** `2026-12-01T10:00:00Z` plus `seconds`, at exactly `micros` past that second. */
export function stampAt(seconds: number, micros = 0): string {
  const whole = new Date(BASE_MS + seconds * 1000).toISOString().slice(0, 19);
  return `${whole}.${String(micros).padStart(6, '0')}Z`;
}

/**
 * Order rows written straight to the table, without items, past the per-user cap a checkout
 * enforces. Ids are minted in argument order, so a later row has a larger id.
 */
export async function insertOrderRows(pool: Pool, rows: OrderRowSeed[]): Promise<SeededOrderRow[]> {
  const seeded = rows.map((row) => ({ status: 'PAID', ...row, id: testId() }));
  await pool.query(
    `INSERT INTO orders (id, user_id, status, currency, total_amount, placed_at, created_at)
     SELECT id, user_id, status::order_status, 'VND', 100000, created_at, created_at
     FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::timestamptz[]) AS t(id, user_id, status, created_at)`,
    [seeded.map((r) => r.id), seeded.map((r) => r.userId), seeded.map((r) => r.status), seeded.map((r) => r.createdAt)],
  );
  return seeded;
}

/** The list's order computed apart from the SQL under test: `created_at` desc, then id desc. */
export function newestFirst(rows: SeededOrderRow[]): string[] {
  return [...rows]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (BigInt(b.id) > BigInt(a.id) ? 1 : -1))
    .map((row) => row.id);
}

/**
 * Reads page 1 in page mode with `query`, then follows `nextCursor` until it is null, as a client
 * switching to the cursor after page 1 would. Every cursor page must carry no count.
 */
export async function walkOrderList(
  get: (path: string) => request.Test,
  path: string,
  query: string,
): Promise<{ ids: string[]; pages: OrderListBody[] }> {
  const first = (await get(`${path}?${query}`).expect(200)).body as OrderListBody;
  const pages = [first];
  let cursor = first.nextCursor;
  while (cursor !== null) {
    if (pages.length >= MAX_PAGES) throw new Error(`walk of ${path}?${query} did not end in ${MAX_PAGES} pages`);
    const page = (await get(`${path}?${query}&cursor=${cursor}`).expect(200)).body as OrderListBody;
    expect(page).toMatchObject({ total: null, page: null, totalPages: null });
    pages.push(page);
    cursor = page.nextCursor;
  }
  return { ids: pages.flatMap((page) => page.items.map((item) => item.id)), pages };
}

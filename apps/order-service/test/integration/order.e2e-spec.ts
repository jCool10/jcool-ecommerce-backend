import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { encode } from '@jcool/id-codec';
import { LEASED_NODE_MAX } from '@jcool/id-generator';
import { encodeOrderListCursor } from '../../src/modules/order/interface/order-list-cursor';
import { apiInternalStub } from '../setup/api-internal-stub';
import { authHeader } from '../setup/bearer.helper';
import { idempotencyKeyHeader } from '../setup/idempotency.helper';
import { createTestProduct, repriceSku } from '../setup/fixtures/catalog.fixture';
import { seedStock } from '../setup/fixtures/inventory.fixture';
import { insertOrderRows, newestFirst, stampAt, walkOrderList } from '../setup/fixtures/order-list.fixture';
import { addToCart } from '../setup/fixtures/order-flow.fixture';
import { createTestAdminPrincipal, createTestPrincipal, newPrincipalToken } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';
import { testId } from '../setup/id-service-stub';

const ABSENT_ID = testId();

describe('Order (integration, real Postgres + Redis)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  const server = () => app.getHttpServer();

  describe('POST /orders', () => {
    it('checks out the cart into a PENDING order at frozen unit prices', async () => {
      const token = await newPrincipalToken(app);
      const a = await createTestProduct(app, { priceMinor: 199_000 });
      const b = await createTestProduct(app, { priceMinor: 50_000 });
      await seedStock(app, a.variantId, 5);
      await seedStock(app, b.variantId, 5);
      await addToCart(app, token, a.variantId, 2);
      await addToCart(app, token, b.variantId, 1);

      const res = await request(server()).post('/orders').set(authHeader(token)).set(idempotencyKeyHeader());

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('PENDING');
      expect(res.body.currency).toBe('VND');
      expect(res.body.placedAt).not.toBeNull();
      expect(res.body.items).toHaveLength(2);
      expect(res.body.totalAmountMinor).toBe(199_000 * 2 + 50_000);
      const lineA = res.body.items.find((i: { skuId: string }) => i.skuId === a.variantId);
      expect(lineA).toMatchObject({
        skuId: a.variantId,
        quantity: 2,
        unitPriceMinor: 199_000,
        lineTotalMinor: 398_000,
      });
    });

    // A live-minted id stays under 2^53 for a while yet, so the owner id is built past it explicitly:
    // a Number() on the way to the api or into Postgres would drop digits.
    it("keeps every digit of the caller's id on the cart read and the order it becomes", async () => {
      const { user, accessToken } = await createTestPrincipal(app, {
        id: encode({ tsMs: Date.UTC(2030, 0, 1), nodeId: LEASED_NODE_MAX, sequence: 1 }),
      });
      const { variantId } = await createTestProduct(app, { priceMinor: 100_000 });
      await seedStock(app, variantId, 5);
      await addToCart(app, accessToken, variantId, 1);

      const res = await request(server()).post('/orders').set(authHeader(accessToken)).set(idempotencyKeyHeader());
      expect(res.status).toBe(201);

      expect(BigInt(user.id)).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER));
      expect((await apiInternalStub()).requests('cartLines').map(({ url }) => url)).toEqual([
        `/internal/v1/carts/${user.id}/lines`,
      ]);
      const owners = await pool.query<{ user_id: string; type: string }>(
        `SELECT user_id::text, pg_typeof(user_id)::text AS type FROM orders`,
      );
      expect(owners.rows).toEqual([{ user_id: user.id, type: 'bigint' }]);
    });

    it('rejects checkout from an empty cart with 400', async () => {
      const token = await newPrincipalToken(app);

      const res = await request(server()).post('/orders').set(authHeader(token)).set(idempotencyKeyHeader());

      expect(res.status).toBe(400);
    });

    it('stores an order total past int32', async () => {
      const token = await newPrincipalToken(app);
      // Each line fits int32 on its own (10 units at this price); their sum does not.
      const a = await createTestProduct(app, { priceMinor: 150_000_000 });
      const b = await createTestProduct(app, { priceMinor: 150_000_000 });
      await seedStock(app, a.variantId, 10);
      await seedStock(app, b.variantId, 10);
      await addToCart(app, token, a.variantId, 10);
      await addToCart(app, token, b.variantId, 10);

      const res = await request(server()).post('/orders').set(authHeader(token)).set(idempotencyKeyHeader());

      expect(res.status).toBe(201);
      expect(res.body.totalAmountMinor).toBe(3_000_000_000);
    });

    // The cart is the api's; checkout reads it once and never asks for it to be cleared.
    it('leaves the cart intact after checkout', async () => {
      const { user, accessToken: token } = await createTestPrincipal(app);
      const { variantId } = await createTestProduct(app, { priceMinor: 100_000 });
      await seedStock(app, variantId, 5);
      await addToCart(app, token, variantId, 2);
      const api = await apiInternalStub();

      await request(server()).post('/orders').set(authHeader(token)).set(idempotencyKeyHeader()).expect(201);

      expect(api.calls('cartLines')).toBe(1);
      expect(api.cartOf(user.id)).toEqual([{ skuId: variantId, quantity: 2 }]);
    });
  });

  it('reads a checked-out order by id and in the paged list', async () => {
    const token = await newPrincipalToken(app);
    const { variantId } = await createTestProduct(app, { priceMinor: 100_000 });
    await seedStock(app, variantId, 5);
    await addToCart(app, token, variantId, 3);
    const created = await request(server()).post('/orders').set(authHeader(token)).set(idempotencyKeyHeader());
    const orderId = created.body.id;

    const byId = await request(server()).get(`/orders/${orderId}`).set(authHeader(token));
    const list = await request(server()).get('/orders').set(authHeader(token));

    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({ id: orderId, totalAmountMinor: 300_000 });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ total: 1, page: 1, pageSize: 20, totalPages: 1 });
    expect(list.body.items.map((o: { id: string }) => o.id)).toEqual([orderId]);
  });

  it('keeps the total unchanged when Catalog reprices after checkout', async () => {
    const token = await newPrincipalToken(app);
    const { variantId } = await createTestProduct(app, { priceMinor: 100_000 });
    await seedStock(app, variantId, 5);
    await addToCart(app, token, variantId, 2);
    const created = await request(server()).post('/orders').set(authHeader(token)).set(idempotencyKeyHeader());
    const orderId = created.body.id;
    expect(created.body.totalAmountMinor).toBe(200_000);

    await repriceSku(app, variantId, 150_000);

    const res = await request(server()).get(`/orders/${orderId}`).set(authHeader(token));

    expect(res.status).toBe(200);
    expect(res.body.items[0].unitPriceMinor).toBe(100_000);
    expect(res.body.totalAmountMinor).toBe(200_000);
  });

  it("hides another user's order behind the same 404 as an unknown id", async () => {
    const tokenA = await newPrincipalToken(app);
    const tokenB = await newPrincipalToken(app);
    const { variantId } = await createTestProduct(app, { priceMinor: 100_000 });
    await seedStock(app, variantId, 5);
    await addToCart(app, tokenA, variantId, 1);
    const created = await request(server()).post('/orders').set(authHeader(tokenA)).set(idempotencyKeyHeader());
    const orderId = created.body.id;

    const getByB = await request(server()).get(`/orders/${orderId}`).set(authHeader(tokenB));
    const unknown = await request(server()).get(`/orders/${ABSENT_ID}`).set(authHeader(tokenB));
    const listB = await request(server()).get('/orders').set(authHeader(tokenB));

    expect(getByB.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(listB.body.items).toEqual([]);
  });

  // A refused checkout leaves its row for support to find, but the buyer only ever saw a 409.
  it('shows a REJECTED order to an admin and hides it from its buyer', async () => {
    const token = await newPrincipalToken(app);
    const admin = await createTestAdminPrincipal(app);
    const { variantId } = await createTestProduct(app, { priceMinor: 100_000 });
    await seedStock(app, variantId, 0);
    await addToCart(app, token, variantId, 1);
    await request(server()).post('/orders').set(authHeader(token)).set(idempotencyKeyHeader()).expect(409);
    const { rows } = await pool.query<{ id: string }>(`SELECT id::text FROM orders WHERE status = 'REJECTED'`);
    expect(rows).toHaveLength(1);
    const [{ id }] = rows;

    await request(server()).get(`/orders/${id}`).set(authHeader(token)).expect(404);
    const seen = await request(server()).get(`/admin/orders/${id}`).set(authHeader(admin.accessToken)).expect(200);
    expect(seen.body.status).toBe('REJECTED');
  });

  describe('GET /orders by cursor', () => {
    const asBuyer = (token: string) => (path: string) => request(server()).get(path).set(authHeader(token));

    it('walks 45 orders at pageSize 20 once each, newest first, the cursor pages without a count', async () => {
      const { user, accessToken } = await createTestPrincipal(app);
      const other = await createTestPrincipal(app);
      const mine = await insertOrderRows(
        pool,
        Array.from({ length: 45 }, (_, i) => ({
          userId: user.id,
          // Three orders share one exact stamp at positions 18-20, so page 1 ends inside the tie and
          // only the id in the cursor tells page 2 where to resume.
          createdAt: i >= 24 && i <= 26 ? stampAt(24, 500_000) : stampAt(i, 123_456),
        })),
      );
      await insertOrderRows(pool, [
        { userId: other.user.id, createdAt: stampAt(20) },
        { userId: user.id, createdAt: stampAt(21), status: 'REJECTED' },
        { userId: user.id, createdAt: stampAt(22), status: 'RESERVING' },
      ]);

      const { ids, pages } = await walkOrderList(asBuyer(accessToken), '/orders', 'pageSize=20');

      const tied = mine.filter((row) => row.createdAt === stampAt(24, 500_000)).map((row) => row.id);
      expect(tied.filter((id) => pages[0].items.some((item) => item.id === id))).toHaveLength(2);
      expect(ids).toEqual(newestFirst(mine));
      expect(pages.map((page) => page.items.length)).toEqual([20, 20, 5]);
      expect(pages[0]).toMatchObject({ total: 45, page: 1, pageSize: 20, totalPages: 3 });
      expect(pages[0].nextCursor).toEqual(expect.any(String));
      expect(pages.at(-1)?.nextCursor).toBeNull();
    });

    it('returns both orders placed in one millisecond, a microsecond apart', async () => {
      const { user, accessToken } = await createTestPrincipal(app);
      // The older one gets the larger id, so a cursor cut to the millisecond would skip it.
      const [newer, older] = await insertOrderRows(pool, [
        { userId: user.id, createdAt: stampAt(0, 345_900) },
        { userId: user.id, createdAt: stampAt(0, 345_100) },
      ]);

      const { ids } = await walkOrderList(asBuyer(accessToken), '/orders', 'pageSize=1');

      expect(ids).toEqual([newer.id, older.id]);
    });

    it('gives the last page in page mode a null nextCursor', async () => {
      const { user, accessToken } = await createTestPrincipal(app);
      await insertOrderRows(
        pool,
        Array.from({ length: 4 }, (_, i) => ({ userId: user.id, createdAt: stampAt(i) })),
      );

      const res = await asBuyer(accessToken)('/orders?page=2&pageSize=2').expect(200);

      expect(res.body).toMatchObject({ total: 4, page: 2, totalPages: 2, nextCursor: null });
      expect(res.body.items).toHaveLength(2);
    });

    it("never shows another buyer's order through a cursor naming one of theirs", async () => {
      const victim = await createTestPrincipal(app);
      const prober = await createTestPrincipal(app);
      const own = await insertOrderRows(pool, [
        { userId: prober.user.id, createdAt: stampAt(0) },
        { userId: prober.user.id, createdAt: stampAt(1) },
      ]);
      const [, , newest] = await insertOrderRows(pool, [
        { userId: victim.user.id, createdAt: stampAt(2) },
        { userId: victim.user.id, createdAt: stampAt(3) },
        { userId: victim.user.id, createdAt: stampAt(4) },
      ]);
      const crafted = encodeOrderListCursor({ createdAt: newest.createdAt, id: newest.id });

      const res = await asBuyer(prober.accessToken)(`/orders?cursor=${crafted}`).expect(200);

      expect(res.body.items.map((o: { id: string }) => o.id)).toEqual(newestFirst(own));
      expect(res.body.nextCursor).toBeNull();
    });

    it('answers 400 CURSOR_WITH_PAGE for a cursor sent with page, and 400 INVALID_CURSOR for garbage', async () => {
      const { user, accessToken } = await createTestPrincipal(app);
      const [row] = await insertOrderRows(pool, [{ userId: user.id, createdAt: stampAt(0) }]);
      const cursor = encodeOrderListCursor({ createdAt: row.createdAt, id: row.id });

      const withPage = await asBuyer(accessToken)(`/orders?page=1&cursor=${cursor}`).expect(400);
      const garbage = await asBuyer(accessToken)('/orders?cursor=bm90LWpzb24').expect(400);

      expect(withPage.body.message).toMatchObject({ code: 'CURSOR_WITH_PAGE' });
      expect(garbage.body.message).toMatchObject({ code: 'INVALID_CURSOR' });
    });
  });
});

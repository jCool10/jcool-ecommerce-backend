import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OrderStatus } from '../../src/modules/order/domain/order-status';
import { encodeOrderListCursor } from '../../src/modules/order/interface/order-list-cursor';
import { authHeader } from '../setup/bearer.helper';
import { insertOrderRows, newestFirst, stampAt, walkOrderList } from '../setup/fixtures/order-list.fixture';
import { buyerWithCart, checkout, readOrder, readStock, seedSellableSku } from '../setup/fixtures/order-flow.fixture';
import { createTestAdminPrincipal, mintTestUserId } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool } from '../setup/harness';
import { testId } from '../setup/id-service-stub';
import { resetDatabase } from '../setup/reset-database';

const STOCK = 40;
const ABSENT_ID = testId();

describe('Admin orders (integration, real Postgres)', () => {
  let app: INestApplication;
  let pool: Pool;
  let adminToken: string;
  let variantId: string;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);

  beforeEach(async () => {
    await resetDatabase(pool);
    adminToken = (await createTestAdminPrincipal(app)).accessToken;
    variantId = (await seedSellableSku(app, { onHand: STOCK })).variantId;
  });

  const server = () => app.getHttpServer();

  const asAdmin = (path: string): request.Test => request(server()).get(path).set(authHeader(adminToken));

  async function placeOrder(quantity = 1): Promise<{ token: string; orderId: string; userId: string }> {
    const token = await buyerWithCart(app, variantId, quantity);
    const orderId = (await checkout(app, token).expect(201)).body.id as string;
    const userId = (await readOrder(app, orderId)).userId;
    return { token, orderId, userId };
  }

  describe('GET /admin/orders', () => {
    it("lists every buyer's orders, newest first, in a counted envelope", async () => {
      const first = await placeOrder();
      const second = await placeOrder();

      const res = await asAdmin('/admin/orders').expect(200);

      expect(res.body).toMatchObject({ total: 2, page: 1, pageSize: 20, totalPages: 1 });
      expect(res.body.items.map((o: { id: string }) => o.id)).toEqual([second.orderId, first.orderId]);
    });

    it('pages with a total that counts the whole result', async () => {
      for (let i = 0; i < 3; i++) await placeOrder();

      const page1 = await asAdmin('/admin/orders?page=1&pageSize=2').expect(200);
      const page2 = await asAdmin('/admin/orders?page=2&pageSize=2').expect(200);

      expect(page1.body).toMatchObject({ total: 3, page: 1, pageSize: 2, totalPages: 2 });
      expect(page1.body.items).toHaveLength(2);
      expect(page2.body).toMatchObject({ total: 3, page: 2, totalPages: 2 });
      expect(page2.body.items).toHaveLength(1);
      // An unstable sort would repeat or drop rows across the page boundary.
      const ids = [...page1.body.items, ...page2.body.items].map((o: { id: string }) => o.id);
      expect(new Set(ids).size).toBe(3);
    });

    it('filters by status and by buyer', async () => {
      const kept = await placeOrder();
      const cancelled = await placeOrder();
      await request(server()).post(`/admin/orders/${cancelled.orderId}/cancel`).set(authHeader(adminToken)).expect(200);

      const pending = await asAdmin(`/admin/orders?status=${OrderStatus.PENDING}`).expect(200);
      expect(pending.body.items.map((o: { id: string }) => o.id)).toEqual([kept.orderId]);

      const mine = await asAdmin(`/admin/orders?userId=${kept.userId}`).expect(200);
      expect(mine.body).toMatchObject({ total: 1 });
      expect(mine.body.items[0].id).toBe(kept.orderId);
    });

    it('rejects an unknown status, an oversized page or a malformed user id', async () => {
      await asAdmin('/admin/orders?status=SHIPPED').expect(400);
      await asAdmin('/admin/orders?pageSize=500').expect(400);
      await asAdmin('/admin/orders?userId=not-an-id').expect(400);
    });

    it('walks one status by cursor across buyers, each order once, ending on a full page', async () => {
      const buyers = [mintTestUserId(), mintTestUserId(), mintTestUserId()];
      const rows = await insertOrderRows(
        pool,
        Array.from({ length: 35 }, (_, i) => ({
          userId: buyers[i % buyers.length],
          createdAt: stampAt(i, 250_000),
          // Every fourth one cancelled, so the filter skips rows inside each page's range.
          status: i % 4 === 3 ? OrderStatus.CANCELLED : OrderStatus.PAID,
        })),
      );
      const paid = rows.filter((row) => row.status === OrderStatus.PAID);
      expect(paid).toHaveLength(27);

      const { ids, pages } = await walkOrderList(asAdmin, '/admin/orders', `status=${OrderStatus.PAID}&pageSize=9`);

      expect(ids).toEqual(newestFirst(paid));
      expect(pages.map((page) => page.items.length)).toEqual([9, 9, 9]);
      expect(pages[0]).toMatchObject({ total: 27, page: 1, totalPages: 3 });
    });

    it('applies the request filters to a cursor page, never ones carried over from the first', async () => {
      const [buyer, other] = [mintTestUserId(), mintTestUserId()];
      const rows = await insertOrderRows(
        pool,
        Array.from({ length: 6 }, (_, i) => ({ userId: i % 2 === 0 ? buyer : other, createdAt: stampAt(i) })),
      );
      const first = await asAdmin(`/admin/orders?userId=${buyer}&pageSize=1`).expect(200);

      const unfiltered = await asAdmin(`/admin/orders?pageSize=10&cursor=${first.body.nextCursor}`).expect(200);

      const all = newestFirst(rows);
      const [newestOfBuyer] = newestFirst(rows.filter((row) => row.userId === buyer));
      expect(first.body.items.map((o: { id: string }) => o.id)).toEqual([newestOfBuyer]);
      expect(unfiltered.body.items.map((o: { id: string }) => o.id)).toEqual(all.slice(all.indexOf(newestOfBuyer) + 1));
    });

    it('answers 400 for a malformed cursor or a cursor sent with page', async () => {
      const [row] = await insertOrderRows(pool, [{ userId: mintTestUserId(), createdAt: stampAt(0) }]);
      const cursor = encodeOrderListCursor({ createdAt: row.createdAt, id: row.id });

      const garbage = await asAdmin('/admin/orders?cursor=%7B%7D').expect(400);
      const withPage = await asAdmin(`/admin/orders?page=2&cursor=${cursor}`).expect(400);

      expect(garbage.body.message).toMatchObject({ code: 'INVALID_CURSOR' });
      expect(withPage.body.message).toMatchObject({ code: 'CURSOR_WITH_PAGE' });
    });
  });

  describe('GET /admin/orders/:id', () => {
    it("reads any buyer's order without being that buyer", async () => {
      const { orderId } = await placeOrder(2);

      const res = await asAdmin(`/admin/orders/${orderId}`).expect(200);

      expect(res.body).toMatchObject({ id: orderId, status: OrderStatus.PENDING });
      expect(res.body.items).toHaveLength(1);
    });

    it('answers 404 for an unknown order', async () => {
      await asAdmin(`/admin/orders/${ABSENT_ID}`).expect(404);
    });
  });

  describe('POST /admin/orders/:id/cancel', () => {
    it('force-cancels an order with an admin reason, and 404s an unknown one', async () => {
      const { orderId } = await placeOrder(3);

      const res = await request(server())
        .post(`/admin/orders/${orderId}/cancel`)
        .set(authHeader(adminToken))
        .expect(200);

      expect(res.body).toMatchObject({ id: orderId, status: OrderStatus.CANCELLED });
      const order = await readOrder(app, orderId);
      expect(order.status).toBe(OrderStatus.CANCELLED);
      expect(order.finalizeReason).toBe('admin:cancel');
      expect((await readStock(app, variantId)).quantityReserved).toBe(0);
      await request(server()).post(`/admin/orders/${ABSENT_ID}/cancel`).set(authHeader(adminToken)).expect(404);
    });
  });
});

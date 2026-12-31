import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DrizzleDB } from '../../src/shared/infrastructure/database/drizzle.tokens';
import * as schema from '../../src/shared/infrastructure/database/schema';
import { authHeader } from '../setup/bearer.helper';
import {
  archiveTestCategory,
  createTestCategory,
  createTestProduct,
  seedProducts,
} from '../setup/fixtures/catalog.fixture';
import { createTestAdminPrincipal, newPrincipalToken } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';
import { resetCatalogCache } from '../setup/reset-cache';
import { resetDatabase } from '../setup/reset-database';

const RACE_ROUNDS = 5;

interface AdminListItem {
  id: string;
  status: string;
  skus: { id: string; sku: string; archivedAt: string | null }[];
}

describe('Catalog admin rules (integration, real Postgres + Redis)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  let token: string;

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);

  beforeEach(async () => {
    await resetDatabase(pool);
    await resetCatalogCache(app);
    token = (await createTestAdminPrincipal(app)).accessToken;
  });

  const send = (method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, body?: object): request.Test => {
    const req = request(app.getHttpServer())[method](path).set(authHeader(token));
    return body ? req.send(body) : req;
  };

  describe('an archived category', () => {
    it('takes its products off sale for the cart', async () => {
      const product = await createTestProduct(app);
      const buyer = await newPrincipalToken(app);
      const add = () =>
        request(app.getHttpServer())
          .post('/cart/items')
          .set(authHeader(buyer))
          .send({ skuId: product.variantId, quantity: 1 });
      await add().expect(200);

      await archiveTestCategory(app, product.categoryId);

      await add().expect(404);
      const { body } = await request(app.getHttpServer()).get('/cart').set(authHeader(buyer)).expect(200);
      expect(body.items).toEqual([expect.objectContaining({ skuId: product.variantId, isActive: false })]);
    });

    it('refuses to activate a product still filed under it, and accepts other edits', async () => {
      const product = await createTestProduct(app, { status: 'ARCHIVED' });
      await send('delete', `/admin/categories/${product.categoryId}`).expect(200);

      await send('patch', `/admin/products/${product.productId}`, { status: 'ACTIVE' }).expect(409);
      await send('patch', `/admin/products/${product.productId}`, { name: 'Renamed while archived' }).expect(200);
      await send('patch', `/admin/products/${testId()}`, { status: 'ACTIVE' }).expect(404);

      const live = await createTestCategory(app);
      const moved = await send('patch', `/admin/products/${product.productId}`, {
        status: 'ACTIVE',
        categoryId: live.id,
      }).expect(200);
      expect(moved.body).toMatchObject({ status: 'ACTIVE', categoryId: live.id });
    });

    it('never ends up holding a product activated while it was being archived', async () => {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const { categoryId, productId } = await createTestProduct(app, { status: 'ARCHIVED' });

        const [archived, activated] = await Promise.all([
          send('delete', `/admin/categories/${categoryId}`),
          send('patch', `/admin/products/${productId}`, { status: 'ACTIVE' }),
        ]);

        expect([
          [200, 409],
          [409, 200],
        ]).toContainEqual([archived.status, activated.status]);
      }
    });
  });

  describe('prices', () => {
    it('refuses a currency other than VND and an amount of zero', async () => {
      const { variantId } = await createTestProduct(app);
      const price = (body: object) => send('put', `/admin/skus/${variantId}/price`, body);

      await price({ amountMinor: 310, currency: 'USD' }).expect(400);
      await price({ amountMinor: 0 }).expect(400);
      expect((await price({ amountMinor: 1, currency: 'VND' }).expect(200)).body).toMatchObject({ currency: 'VND' });
    });

    it('leaves a price stored in another currency off the product page and the list', async () => {
      const { slug, variantId } = await createTestProduct(app, { priceMinor: 199_000 });
      await db.insert(schema.prices).values({ id: testId(), variantId, currency: 'USD', amountMinor: 310 });
      const vndOnly = [{ currency: 'VND', amountMinor: 199_000 }];

      const detail = await request(app.getHttpServer()).get(`/products/${slug}`).expect(200);
      const list = await request(app.getHttpServer()).get('/products').expect(200);

      expect(detail.body.variants[0].prices).toEqual(vndOnly);
      expect(list.body.items[0].variants[0].prices).toEqual(vndOnly);
    });
  });

  describe('an explicit null in a PATCH', () => {
    it('is refused with 400 where the field cannot be empty', async () => {
      const { categoryId, productId, variantId } = await createTestProduct(app);
      const refused: [string, object][] = [
        [`/admin/categories/${categoryId}`, { name: null }],
        [`/admin/categories/${categoryId}`, { slug: null }],
        [`/admin/products/${productId}`, { name: null }],
        [`/admin/products/${productId}`, { slug: null }],
        [`/admin/products/${productId}`, { categoryId: null }],
        [`/admin/products/${productId}`, { status: null }],
        [`/admin/skus/${variantId}`, { sku: null }],
        [`/admin/skus/${variantId}`, { name: null }],
      ];

      const answers: [string, object, number][] = [];
      for (const [path, body] of refused) answers.push([path, body, (await send('patch', path, body)).status]);

      expect(answers).toEqual(refused.map(([path, body]) => [path, body, 400]));
    });

    it('clears a description and moves a category back to the top level', async () => {
      const { categoryId, productId } = await createTestProduct(app);
      const parent = await createTestCategory(app);
      await send('patch', `/admin/categories/${categoryId}`, { parentId: parent.id }).expect(200);

      const category = await send('patch', `/admin/categories/${categoryId}`, { parentId: null }).expect(200);
      const product = await send('patch', `/admin/products/${productId}`, { description: null }).expect(200);

      expect(category.body.parentId).toBeNull();
      expect(product.body.description).toBeNull();
    });
  });

  describe('the category tree', () => {
    const parentOf = async (id: string) =>
      (await db.select().from(schema.categories).where(eq(schema.categories.id, id)))[0].parentId;

    it('refuses a parent that does not exist or is archived with 404', async () => {
      const child = await createTestCategory(app);
      const archived = await createTestCategory(app);
      await archiveTestCategory(app, archived.id);

      for (const parentId of [testId(), archived.id]) {
        await send('patch', `/admin/categories/${child.id}`, { parentId }).expect(404);
        await send('post', '/admin/categories', { name: 'Orphan', slug: 'orphan', parentId }).expect(404);
      }
      expect(await parentOf(child.id)).toBeNull();
    });

    it('refuses a category as its own parent or under its own descendant with 409', async () => {
      const [root, middle, leaf] = [
        await createTestCategory(app),
        await createTestCategory(app),
        await createTestCategory(app),
      ];
      await send('patch', `/admin/categories/${middle.id}`, { parentId: root.id }).expect(200);
      await send('patch', `/admin/categories/${leaf.id}`, { parentId: middle.id }).expect(200);

      await send('patch', `/admin/categories/${root.id}`, { parentId: root.id }).expect(409);
      await send('patch', `/admin/categories/${root.id}`, { parentId: leaf.id }).expect(409);
      await send('patch', `/admin/categories/${leaf.id}`, { parentId: root.id }).expect(200);
    });

    it('lets one of two crossing moves through, never both', async () => {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const [a, b] = [await createTestCategory(app), await createTestCategory(app)];

        const statuses = await Promise.all([
          send('patch', `/admin/categories/${a.id}`, { parentId: b.id }).then((res) => res.status),
          send('patch', `/admin/categories/${b.id}`, { parentId: a.id }).then((res) => res.status),
        ]);

        expect(statuses.sort()).toEqual([200, 409]);
      }
    });
  });

  describe('un-archiving', () => {
    it('puts a SKU back on sale', async () => {
      const { slug, variantId } = await createTestProduct(app);
      const skusOnPage = async () =>
        (await request(app.getHttpServer()).get(`/products/${slug}`).expect(200)).body.variants.map(
          (variant: { id: string }) => variant.id,
        );
      await send('delete', `/admin/skus/${variantId}`).expect(200);
      expect(await skusOnPage()).toEqual([]);

      const restored = await send('post', `/admin/skus/${variantId}/unarchive`).expect(200);

      expect(restored.body).toMatchObject({ id: variantId, archivedAt: null });
      expect(await skusOnPage()).toEqual([variantId]);
      await send('post', `/admin/skus/${variantId}/unarchive`).expect(200);
      await send('post', `/admin/skus/${testId()}/unarchive`).expect(404);
    });

    it('reopens a category for its products', async () => {
      const { categoryId, productId, slug } = await createTestProduct(app, { status: 'ARCHIVED' });
      await send('delete', `/admin/categories/${categoryId}`).expect(200);

      const restored = await send('post', `/admin/categories/${categoryId}/unarchive`).expect(200);

      expect(restored.body).toMatchObject({ id: categoryId, archivedAt: null });
      await send('patch', `/admin/products/${productId}`, { status: 'ACTIVE' }).expect(200);
      await request(app.getHttpServer()).get(`/products/${slug}`).expect(200);
      await send('post', `/admin/categories/${testId()}/unarchive`).expect(404);
    });
  });

  describe('GET /admin/products', () => {
    const list = async (query: Record<string, string | number> = {}) =>
      (await send('get', '/admin/products').query(query).expect(200)).body as {
        items: AdminListItem[];
        nextCursor: string | null;
      };

    it('finds a draft again by status and gives what activating it takes', async () => {
      const { id: categoryId } = await createTestCategory(app);
      const draft = await send('post', '/admin/products', { name: 'Lamp', slug: 'lamp', categoryId }).expect(201);
      const sku = await send('post', `/admin/products/${draft.body.id}/skus`, { sku: 'LAMP-1', name: 'Lamp' });
      await createTestProduct(app);

      const { items, nextCursor } = await list({ status: 'DRAFT' });

      expect(nextCursor).toBeNull();
      expect(items).toEqual([{ ...draft.body, skus: [sku.body] }]);
      await send('patch', `/admin/products/${items[0].id}`, { status: 'ACTIVE' }).expect(200);
      await request(app.getHttpServer()).get('/products/lamp').expect(200);
    });

    it('walks every product once, newest first, archived ones and archived SKUs included', async () => {
      const { productIds } = await seedProducts(app, 5);
      const archived = await createTestProduct(app, { status: 'ARCHIVED' });
      await send('delete', `/admin/skus/${archived.variantId}`).expect(200);

      const seen: AdminListItem[] = [];
      let cursor: string | null = null;
      do {
        const page = await list({ pageSize: 2, ...(cursor ? { cursor } : {}) });
        seen.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);

      expect(seen.map((item) => item.id)).toEqual([archived.productId, ...productIds.reverse()]);
      expect(seen[0].skus).toEqual([
        expect.objectContaining({ id: archived.variantId, archivedAt: expect.any(String) }),
      ]);
    });

    it('refuses a bad filter with 400 and anyone but an admin', async () => {
      for (const query of [{ status: 'GONE' }, { cursor: 'not-one' }, { pageSize: 101 }]) {
        await send('get', '/admin/products').query(query).expect(400);
      }
      await request(app.getHttpServer()).get('/admin/products').expect(401);
      await request(app.getHttpServer())
        .get('/admin/products')
        .set(authHeader(await newPrincipalToken(app)))
        .expect(403);
    });
  });

  describe('GET /categories', () => {
    const publicCategories = async () =>
      (await request(app.getHttpServer()).get('/categories').expect(200)).body.items as {
        id: string;
        parentId: string | null;
      }[];

    it('lists live categories to an anonymous reader, each with its parent', async () => {
      const parent = await createTestCategory(app, 'A parent');
      const child = await createTestCategory(app, 'B child');
      await send('patch', `/admin/categories/${child.id}`, { parentId: parent.id }).expect(200);

      const items = await publicCategories();

      expect(items).toEqual([
        { id: parent.id, name: expect.stringContaining('A parent'), slug: parent.slug, parentId: null },
        { id: child.id, name: expect.stringContaining('B child'), slug: child.slug, parentId: parent.id },
      ]);
    });

    it('drops an archived category at once and lifts its children to the top level', async () => {
      const parent = await createTestCategory(app);
      const child = await createTestCategory(app);
      await send('patch', `/admin/categories/${child.id}`, { parentId: parent.id }).expect(200);
      expect(await publicCategories()).toHaveLength(2);

      await send('delete', `/admin/categories/${parent.id}`).expect(200);

      expect(await publicCategories()).toEqual([expect.objectContaining({ id: child.id, parentId: null })]);
    });

    it('answers from the cache until a category changes', async () => {
      const { id } = await createTestCategory(app);
      await publicCategories();
      await db.update(schema.categories).set({ name: 'Behind the cache' }).where(eq(schema.categories.id, id));

      expect(await publicCategories()).not.toEqual([expect.objectContaining({ name: 'Behind the cache' })]);
      await send('patch', `/admin/categories/${id}`, { slug: 'moved-on' }).expect(200);
      expect(await publicCategories()).toEqual([
        expect.objectContaining({ name: 'Behind the cache', slug: 'moved-on' }),
      ]);
    });
  });
});

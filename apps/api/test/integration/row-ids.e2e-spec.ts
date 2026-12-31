import type { INestApplication } from '@nestjs/common';
import type { Pool } from 'pg';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { apiReadRoutes } from '@jcool/internal-contracts';
import { MINTED_ID, NOT_ENTITY_IDS, NUMERIC_ID_COLUMNS, testId } from '@jcool/testing/entity-ids';
import { authHeader } from '../setup/bearer.helper';
import { addToCart } from '../setup/cart.helper';
import { createTestCategory, createTestProduct } from '../setup/fixtures/catalog.fixture';
import { createTestAdminPrincipal, createTestPrincipal } from '../setup/fixtures/principal.fixture';
import { closeAppAfterAll, createTestAppWithPool, resetDatabaseBeforeEach } from '../setup/harness';

const HEX_SLUG = '01a2ba95d0b77450b3d48a7aea122401';
const UUID_SLUG = '01a2ba95-d0b7-7450-b3d4-8a7aea122401';

describe('Row ids (integration, real Postgres + Redis)', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    ({ app, pool } = await createTestAppWithPool());
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);

  const http = () => request(app.getHttpServer());

  const expectMintedIds = async (sql: string): Promise<void> => {
    const { rows } = await pool.query<{ id: string }>(sql);
    expect(rows.length).toBeGreaterThan(0);
    for (const { id } of rows) expect(id).toMatch(MINTED_ID);
  };

  it('keeps every id in a uuid column', async () => {
    expect((await pool.query(NUMERIC_ID_COLUMNS)).rows).toEqual([]);
  });

  it('mints the cart and its lines', async () => {
    const sku = await createTestProduct(app);
    const { accessToken } = await createTestPrincipal(app);

    await addToCart(app, accessToken, sku.variantId, 2);

    await expectMintedIds('SELECT id FROM carts');
    await expectMintedIds('SELECT id FROM cart_items');
  });

  it('mints catalog ids', async () => {
    const auth = authHeader((await createTestAdminPrincipal(app)).accessToken);

    const category = await http().post('/admin/categories').set(auth).send({ name: 'Ids', slug: 'ids' }).expect(201);
    const product = await http()
      .post('/admin/products')
      .set(auth)
      .send({ name: 'Id product', slug: 'id-product', categoryId: category.body.id })
      .expect(201);
    const sku = await http()
      .post(`/admin/products/${product.body.id}/skus`)
      .set(auth)
      .send({ sku: 'ID-SKU-1', name: 'Default' })
      .expect(201);
    await http().put(`/admin/skus/${sku.body.id}/price`).set(auth).send({ amountMinor: 10_000 }).expect(200);

    for (const table of ['categories', 'products', 'product_variants', 'prices', 'outbox']) {
      await expectMintedIds(`SELECT id FROM ${table}`);
    }
  });

  describe('an id in capitals', () => {
    it('finds the product and answers the lower-case id', async () => {
      const { productId } = await createTestProduct(app);

      const { body } = await http().get(`/products/${productId.toUpperCase()}`).expect(200);

      expect(body.id).toBe(productId);
    });

    it('is the same cart line', async () => {
      const { variantId } = await createTestProduct(app);
      const { accessToken } = await createTestPrincipal(app);
      await addToCart(app, accessToken, variantId, 1);

      await addToCart(app, accessToken, variantId.toUpperCase(), 2);
      const { body } = await http()
        .patch(`/cart/items/${variantId.toUpperCase()}`)
        .set(authHeader(accessToken))
        .send({ quantity: 4 })
        .expect(200);

      expect(body.items).toEqual([expect.objectContaining({ skuId: variantId, quantity: 4 })]);
    });
  });

  it('404s an id nobody minted', async () => {
    const { accessToken } = await createTestPrincipal(app);

    await http().get(`/products/${testId()}`).expect(404);
    await http().patch(`/cart/items/${testId()}`).set(authHeader(accessToken)).send({ quantity: 1 }).expect(404);
  });

  it.each(NOT_ENTITY_IDS)('400s %j wherever only an id belongs', async (notAnId) => {
    const buyer = authHeader((await createTestPrincipal(app)).accessToken);
    const admin = authHeader((await createTestAdminPrincipal(app)).accessToken);
    const orderService = { authorization: `Bearer ${process.env.INTERNAL_CALLER_TOKEN_ORDER_SERVICE}` };
    const id = encodeURIComponent(notAnId);
    const category = { name: 'Named', slug: 'named' };

    const answers = [
      await http().post('/cart/items').set(buyer).send({ skuId: notAnId, quantity: 1 }),
      await http().patch(`/cart/items/${id}`).set(buyer).send({ quantity: 1 }),
      await http().delete(`/cart/items/${id}`).set(buyer),
      await http()
        .post('/admin/categories')
        .set(admin)
        .send({ ...category, parentId: notAnId }),
      await http().patch(`/admin/categories/${id}`).set(admin).send({ name: 'Named' }),
      await http().delete(`/admin/categories/${id}`).set(admin),
      await http().post(`/admin/categories/${id}/unarchive`).set(admin),
      await http().get(`/admin/products?cursor=${id}`).set(admin),
      await http()
        .post('/admin/products')
        .set(admin)
        .send({ ...category, categoryId: notAnId }),
      await http().patch(`/admin/products/${id}`).set(admin).send({ name: 'Named' }),
      await http().delete(`/admin/products/${id}`).set(admin),
      await http().post(`/admin/products/${id}/skus`).set(admin).send({ sku: 'SKU-1', name: 'Default' }),
      await http().patch(`/admin/skus/${id}`).set(admin).send({ name: 'Named' }),
      await http().delete(`/admin/skus/${id}`).set(admin),
      await http().post(`/admin/skus/${id}/unarchive`).set(admin),
      await http().put(`/admin/skus/${id}/price`).set(admin).send({ amountMinor: 10_000 }),
      await http().get(`/admin/products/${id}/images`).set(admin),
      await http().post(`/admin/products/${id}/images`).set(admin).send({ assetId: testId() }),
      await http().post(`/admin/products/${testId()}/images`).set(admin).send({ assetId: notAnId }),
      await http()
        .patch(`/admin/products/${testId()}/images`)
        .set(admin)
        .send({ imageIds: [notAnId] }),
      await http().delete(`/admin/products/${testId()}/images/${id}`).set(admin),
      await http().post(`/admin/media/uploads/${id}/complete`).set(admin),
      await http().get(apiReadRoutes.cartLines(notAnId)).set(orderService),
      await http()
        .post(apiReadRoutes.skuViews)
        .set(orderService)
        .send({ skuIds: [notAnId] }),
    ];

    expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 400));
    for (const { text } of answers) expect(text).toMatch(/id is expected|must be an id/);
  });

  // The path takes a slug too, so what is no id is a product nobody listed.
  it.each(NOT_ENTITY_IDS)('404s %j as a product', async (notAnId) => {
    await http()
      .get(`/products/${encodeURIComponent(notAnId)}`)
      .expect(404);
    await http()
      .get(`/products/${encodeURIComponent(notAnId)}/availability`)
      .expect(404);
  });

  describe('a slug that looks like an id', () => {
    it('is refused, since the product could never be read by it', async () => {
      const auth = authHeader((await createTestAdminPrincipal(app)).accessToken);
      const { productId, categoryId } = await createTestProduct(app);

      const refused = [
        await http().post('/admin/categories').set(auth).send({ name: 'Ids', slug: UUID_SLUG }),
        await http().patch(`/admin/categories/${categoryId}`).set(auth).send({ slug: UUID_SLUG }),
        await http().post('/admin/products').set(auth).send({ name: 'Ids', slug: UUID_SLUG, categoryId }),
        await http().patch(`/admin/products/${productId}`).set(auth).send({ slug: UUID_SLUG }),
      ];

      expect(refused.map(({ status }) => status)).toEqual([400, 400, 400, 400]);
      for (const { text } of refused) expect(text).toContain('must not have the shape of an id');
    });

    it('still works as 32 hex digits without the dashes', async () => {
      const auth = authHeader((await createTestAdminPrincipal(app)).accessToken);
      const { id: categoryId } = await createTestCategory(app);
      const { body: product } = await http()
        .post('/admin/products')
        .set(auth)
        .send({ name: 'Hex', slug: HEX_SLUG, categoryId, status: 'ACTIVE' })
        .expect(201);

      expect((await http().get(`/products/${HEX_SLUG}`).expect(200)).body.id).toBe(product.id);
    });
  });
});

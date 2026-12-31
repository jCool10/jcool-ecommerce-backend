import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DrizzleDB } from '../../src/shared/infrastructure/database/drizzle.tokens';
import * as schema from '../../src/shared/infrastructure/database/schema';
import { authHeader } from '../setup/bearer.helper';
import { createTestProduct, type TestProduct } from '../setup/fixtures/catalog.fixture';
import { createTestAdminPrincipal } from '../setup/fixtures/principal.fixture';
import { createTestAppWithObjectStorage } from '../setup/harness';
import { startObjectStorage, type StartedObjectStorage } from '../setup/object-storage';
import { resetCatalogCache } from '../setup/reset-cache';
import { resetDatabase } from '../setup/reset-database';
import { testId } from '@jcool/testing/entity-ids';

const ABSENT_ID = testId();

// Catalog stores asset ids; the URL is resolved after the cache, so a cached product can carry a
// short-lived signed URL.
describe('Product images (integration, real MinIO + Postgres + Redis)', () => {
  let storage: StartedObjectStorage;
  let app: INestApplication;
  let pool: Pool;
  let db: DrizzleDB;
  let adminToken: string;
  let product: TestProduct;

  beforeAll(async () => {
    storage = await startObjectStorage();
    ({ app, pool, db } = await createTestAppWithObjectStorage(storage));
  }, 180_000);

  // The app closes before the bucket it holds connections to.
  afterAll(async () => {
    await app?.close();
    await storage?.stop();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    await storage.clear();
    await resetCatalogCache(app);
    adminToken = (await createTestAdminPrincipal(app)).accessToken;
    product = await createTestProduct(app);
  });

  const server = () => app.getHttpServer();

  async function seedAsset(status: 'PENDING' | 'READY' | 'ATTACHED' = 'READY'): Promise<string> {
    const uploader = (await createTestAdminPrincipal(app)).user.id;
    const [row] = await db
      .insert(schema.mediaAssets)
      .values({
        id: testId(),
        storageKey: `media/${crypto.randomUUID()}.png`,
        contentType: 'image/png',
        sizeBytes: 100,
        status,
        uploadedBy: uploader,
        expiresAt: status === 'ATTACHED' ? null : new Date(Date.now() + 3_600_000),
      })
      .returning();
    await storage.put(row.storageKey, 'x'.repeat(100), 'image/png');
    return row.id;
  }

  const attach = (assetId: string, body: Record<string, unknown> = {}): request.Test =>
    request(server())
      .post(`/admin/products/${product.productId}/images`)
      .set(authHeader(adminToken))
      .send({ assetId, ...body });

  const detail = (): request.Test => request(server()).get(`/products/${product.productId}`);

  const assetStatus = async (assetId: string): Promise<string | undefined> =>
    (await db.select().from(schema.mediaAssets).where(eq(schema.mediaAssets.id, assetId)))[0]?.status;

  it('attaches a READY asset and serves it on the public detail', async () => {
    const assetId = await seedAsset();

    const created = await attach(assetId).expect(201);
    expect(created.body.assetId).toBe(assetId);
    expect(created.body.position).toBe(0);
    const [asset] = await db.select().from(schema.mediaAssets).where(eq(schema.mediaAssets.id, assetId));
    expect(asset).toMatchObject({ status: 'ATTACHED', expiresAt: null });

    const res = await detail().expect(200);
    expect(res.body.images).toHaveLength(1);
    expect(res.body.images[0].assetId).toBe(assetId);
    expect(res.body.images[0].url).toContain(storage.bucket);
  });

  it('refuses an asset whose upload was never confirmed', async () => {
    const assetId = await seedAsset('PENDING');

    await attach(assetId).expect(409);

    expect(await assetStatus(assetId)).toBe('PENDING');
    expect(await db.select().from(schema.productImages)).toEqual([]);
    expect((await detail().expect(200)).body.images).toEqual([]);
  });

  it('refuses an asset already attached, here or on another product', async () => {
    const elsewhere = await seedAsset('ATTACHED');
    const here = await seedAsset();
    await attach(here).expect(201);

    await attach(elsewhere).expect(409);
    await attach(here).expect(409);

    expect(await db.select().from(schema.productImages)).toHaveLength(1);
  });

  it('404s an attach to a product that does not exist', async () => {
    const assetId = await seedAsset();

    await request(server())
      .post(`/admin/products/${ABSENT_ID}/images`)
      .set(authHeader(adminToken))
      .send({ assetId })
      .expect(404);
  });

  it('appends each new image after the last', async () => {
    const first = await seedAsset();
    const second = await seedAsset();

    expect((await attach(first).expect(201)).body.position).toBe(0);
    expect((await attach(second).expect(201)).body.position).toBe(1);

    const res = await detail().expect(200);
    expect(res.body.images.map((image: { assetId: string }) => image.assetId)).toEqual([first, second]);
  });

  it('detaches an image and hands the asset back to the sweep', async () => {
    const assetId = await seedAsset();
    const imageId = (await attach(assetId).expect(201)).body.id as string;

    await request(server())
      .delete(`/admin/products/${product.productId}/images/${imageId}`)
      .set(authHeader(adminToken))
      .expect(204);

    expect(await assetStatus(assetId)).toBe('DETACHED');
    const [row] = await db.select().from(schema.mediaAssets).where(eq(schema.mediaAssets.id, assetId));
    expect(row.expiresAt).not.toBeNull();
    expect(await storage.exists(row.storageKey)).toBe(true);
    expect((await detail().expect(200)).body.images).toEqual([]);
  });

  it('404s a detach for an image that is not on that product', async () => {
    await request(server())
      .delete(`/admin/products/${product.productId}/images/${ABSENT_ID}`)
      .set(authHeader(adminToken))
      .expect(404);
  });

  it('reorders the whole set at once', async () => {
    const first = (await attach(await seedAsset()).expect(201)).body.id as string;
    const second = (await attach(await seedAsset()).expect(201)).body.id as string;

    const res = await request(server())
      .patch(`/admin/products/${product.productId}/images`)
      .set(authHeader(adminToken))
      .send({ imageIds: [second, first] })
      .expect(200);

    expect(res.body.map((image: { id: string }) => image.id)).toEqual([second, first]);

    const publicImages = (await detail().expect(200)).body.images as { assetId: string }[];
    expect(publicImages).toHaveLength(2);
  });

  it('refuses a reorder that leaves an image out', async () => {
    const first = (await attach(await seedAsset()).expect(201)).body.id as string;
    await attach(await seedAsset()).expect(201);

    await request(server())
      .patch(`/admin/products/${product.productId}/images`)
      .set(authHeader(adminToken))
      .send({ imageIds: [first] })
      .expect(409);
  });

  it('refuses an order naming an image from another product', async () => {
    const mine = (await attach(await seedAsset()).expect(201)).body.id as string;

    await request(server())
      .patch(`/admin/products/${product.productId}/images`)
      .set(authHeader(adminToken))
      .send({ imageIds: [mine, ABSENT_ID] })
      .expect(409);
  });

  it('shows an attach on the next read of a cached product', async () => {
    expect((await detail().expect(200)).body.images).toEqual([]);

    const assetId = await seedAsset();
    await attach(assetId).expect(201);

    const res = await detail().expect(200);
    expect(res.body.images.map((image: { assetId: string }) => image.assetId)).toEqual([assetId]);
  });

  it('carries images through the list endpoint', async () => {
    const assetId = await seedAsset();
    await attach(assetId).expect(201);

    const res = await request(server()).get('/products').expect(200);

    const listed = (res.body.items as { id: string; images: { assetId: string }[] }[]).find(
      (item) => item.id === product.productId,
    );
    expect(listed?.images.map((image) => image.assetId)).toEqual([assetId]);
  });

  it('serves unsigned, stable URLs once the bucket has a public address', async () => {
    const assetId = await seedAsset();
    await attach(assetId).expect(201);
    const [asset] = await db.select().from(schema.mediaAssets).where(eq(schema.mediaAssets.id, assetId));

    const published = await createTestAppWithObjectStorage(storage, {
      STORAGE_PUBLIC_BASE_URL: 'https://images.test',
    });
    try {
      const res = await request(published.app.getHttpServer()).get(`/products/${product.productId}`).expect(200);
      expect(res.body.images.map((image: { url: string }) => image.url)).toEqual([
        `https://images.test/${asset.storageKey}`,
      ]);
    } finally {
      await published.app.close();
    }
  });
});

import type { INestApplication } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import request from 'supertest';
import { type MockInstance, afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { reservationRoutes, stockGateRoutes, stockRoutes } from '@jcool/internal-contracts';
import { authHeader } from '../setup/bearer.helper';
import { E2E_API_CALLER_TOKEN, E2E_CALLER_TOKEN } from '../setup/e2e-env';
import { createTestAdminPrincipal } from '../setup/fixtures/principal.fixture';
import { internalPost, redisOf } from '../setup/harness';
import { testId } from '@jcool/testing/entity-ids';
import { createTestApp } from '../setup/test-app.factory';

// Past the default tier's 100 per minute.
const BURST = 150;

// Every call comes from a caller's few private addresses, where a per-IP limit would throttle checkout,
// or every product page, as a whole.
describe('Throttling on the internal API (integration)', () => {
  let app: INestApplication;
  let increment: MockInstance<ThrottlerStorage['increment']>;

  beforeAll(async () => {
    // On, so "never throttled" is a claim about the routes rather than about the harness.
    process.env.THROTTLE_ENABLED = 'true';
    app = await createTestApp();
    await redisOf(app).flushdb();
    increment = vi.spyOn(app.get(ThrottlerStorage, { strict: false }), 'increment');
  });

  beforeEach(() => {
    increment.mockClear();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.THROTTLE_ENABLED;
  });

  it.each([
    { route: reservationRoutes.status, token: E2E_CALLER_TOKEN, body: () => ({ orderIds: [testId()] }) },
    { route: stockRoutes.availability, token: E2E_API_CALLER_TOKEN, body: () => ({ variantIds: [testId()] }) },
    {
      route: stockGateRoutes.admit,
      token: E2E_CALLER_TOKEN,
      body: () => ({
        orderId: testId(),
        userId: testId(),
        lines: [{ variantId: testId(), quantity: 1 }],
        userLimit: 3,
        holdMs: 15_000,
      }),
    },
  ])(`never counts, let alone refuses, ${BURST} rapid calls of $route from one address`, async (read) => {
    const body = read.body();

    const refused: number[] = [];
    for (let i = 0; i < BURST; i += 1) {
      const { status } = await internalPost(app, read.route, read.token).send(body);
      if (status !== 200) refused.push(status);
    }

    expect(refused).toEqual([]);
    expect(increment).not.toHaveBeenCalled();
  });

  // The control: the same burst on a throttled route of this app does get refused.
  it(`refuses part of ${BURST} rapid admin reads from one address`, async () => {
    const { accessToken } = await createTestAdminPrincipal(app);
    const path = `/admin/inventory/${testId()}`;

    const statuses = new Set<number>();
    for (let i = 0; i < BURST; i += 1) {
      statuses.add((await request(app.getHttpServer()).get(path).set(authHeader(accessToken))).status);
    }

    expect([...statuses].sort()).toEqual([404, 429]);
    expect(increment).toHaveBeenCalled();
  });
});

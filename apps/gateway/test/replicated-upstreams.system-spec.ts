import { Network, type StartedNetwork, type StartedTestContainer } from 'testcontainers';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildGatewayImage, hits, PUBLIC_PORT, startFixture, startGateway, urlOf } from './gateway-stack';

const ROUTES = { api: '/products', order: '/orders', inventory: '/admin/inventory' } as const;
type Replicated = keyof typeof ROUTES;
const REQUESTS = 20;

interface Answer {
  status: number;
  body: string;
  ms: number;
}

// Two fake replicas behind each name, as compose's replicas sit behind one service name.
describe('gateway: replicated upstreams', () => {
  let network: StartedNetwork;
  let replicas: Record<Replicated, StartedTestContainer[]>;
  let gateway: StartedTestContainer;

  beforeAll(buildGatewayImage);

  beforeEach(async () => {
    network = await new Network().start();
    const names = Object.keys(ROUTES) as Replicated[];
    const started = await Promise.all(
      names.map((name) =>
        Promise.all([1, 2].map(() => startFixture(network, 'fake-upstream.cjs', name, { NAME: name }))),
      ),
    );
    replicas = Object.fromEntries(names.map((name, i) => [name, started[i]])) as typeof replicas;
    gateway = await startGateway(network, {
      API_UPSTREAM_HOST: 'api',
      API_UPSTREAM_PORT: '3000',
      ORDER_UPSTREAM_HOST: 'order',
      ORDER_UPSTREAM_PORT: '3000',
      INVENTORY_UPSTREAM_HOST: 'inventory',
      INVENTORY_UPSTREAM_PORT: '3000',
      // Never called here.
      PAYMENT_UPSTREAM: 'payment:3000',
      // Outlasts every run of requests below, so a replica that failed once stays out for the rest.
      UPSTREAM_FAIL_DURATION: '30s',
      // A stopped replica stays resolved, so the gateway has to find out by dialling it.
      UPSTREAM_DNS_REFRESH: '1h',
    });
  });

  afterEach(async () => {
    await Promise.allSettled([
      gateway?.stop(),
      ...Object.values(replicas ?? {})
        .flat()
        .map((r) => r.stop()),
    ]);
    await network?.stop();
  });

  async function send(path: string, init?: RequestInit): Promise<Answer> {
    const startedAt = Date.now();
    const res = await fetch(urlOf(gateway, PUBLIC_PORT, path), init);
    const echo = (await res.json().catch(() => ({}))) as { body?: string };
    return { status: res.status, body: echo.body ?? '', ms: Date.now() - startedAt };
  }

  it('spreads the api, order and inventory routes over both replicas behind each name', async () => {
    for (const [name, path] of Object.entries(ROUTES) as [Replicated, string][]) {
      for (let i = 0; i < REQUESTS; i += 1) expect((await send(path)).status, path).toBe(200);

      const counts = await Promise.all(replicas[name].map(hits));
      expect(
        counts.reduce((a, b) => a + b),
        name,
      ).toBe(REQUESTS);
      expect(Math.min(...counts), `${name} ${counts.join('/')}`).toBeGreaterThanOrEqual(REQUESTS / 4);
    }
  });

  it('sends a write past a replica that stopped while still resolved, then keeps that replica out', async () => {
    const [stopped, survivor] = replicas.api;
    // Both are in the gateway's resolved set before one goes away.
    await send(ROUTES.api);
    await send(ROUTES.api);
    await stopped.stop({ timeout: 0 });
    const before = await hits(survivor);
    const body = Buffer.from('{"skuId":"1","quantity":2}');

    const answers: Answer[] = [];
    for (let i = 0; i < REQUESTS; i += 1) {
      answers.push(
        await send('/cart/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
      );
    }

    expect(answers.map((answer) => answer.status)).toEqual(Array<number>(REQUESTS).fill(200));
    expect(answers.every((answer) => answer.body === body.toString('base64'))).toBe(true);
    expect((await hits(survivor)) - before).toBe(REQUESTS);
    // Where the round robin's cursor sits decides whether the first or the second request reaches the
    // stopped replica. That request alone pays for the dead dial; the replica sits out after it.
    const timings = answers.map((answer) => answer.ms).join(',');
    const slow = answers.flatMap((answer, i) => (answer.ms > 500 ? [i] : []));
    expect(slow.length <= 1 && slow.every((i) => i < 2), timings).toBe(true);
    expect(Math.max(...answers.map((answer) => answer.ms)), timings).toBeLessThan(2_000);
  });
});

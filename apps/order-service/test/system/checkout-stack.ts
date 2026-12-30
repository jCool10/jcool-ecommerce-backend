import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  GenericContainer,
  getContainerRuntimeClient,
  Network,
  type StartedNetwork,
  type StartedTestContainer,
  Wait,
} from 'testcontainers';
import {
  buildImage,
  buildImages as buildIdServiceAndGatewayImages,
  startIdEtcd,
  startReplicas,
} from '../../../id-service/test/system/replica-set';
import {
  type MetricSample,
  type QueuedJob,
  SagaObserver,
  mailsTo,
  metricSum,
  parseMetrics,
  queueJobs,
} from './checkout-observers';
import {
  type AppService,
  DATABASES,
  type Database,
  databaseUrl,
  PG_USER,
  serviceEnv,
  type StackSecrets,
  stackSecrets,
  TOXIPROXY_PORTS,
} from './checkout-stack-env';
import { FAKE_STRIPE_PORT, FakeStripeControl, startFakeStripe, type StripeFault } from './fake-stripe';
import { startToxiproxy, type Toxic, type Toxiproxy } from './toxiproxy';

const APP_PORT = 3000;
const GATEWAY_PORT = 8080;
const TEMPORAL_PORT = 7233;
const GATEWAY_IMAGE = 'jcool-gateway:system-test';

const APP_IMAGES: Record<AppService, { dockerfile: string; tag: string }> = {
  api: { dockerfile: 'Dockerfile', tag: 'jcool-api:system-test' },
  'user-service': { dockerfile: 'apps/user-service/Dockerfile', tag: 'jcool-user-service:system-test' },
  'inventory-service': { dockerfile: 'apps/inventory-service/Dockerfile', tag: 'jcool-inventory-service:system-test' },
  'payment-service': { dockerfile: 'apps/payment-service/Dockerfile', tag: 'jcool-payment-service:system-test' },
  'order-service': { dockerfile: 'apps/order-service/Dockerfile', tag: 'jcool-order-service:system-test' },
};
const TEMPORAL_IMAGE = { dockerfile: 'infra/temporal/Dockerfile', tag: 'jcool-temporal:system-test' };

/** Containers per replicated service, all behind its one network alias, as docker-compose.replicas.yml runs them. */
export const SYSTEM_REPLICAS = replicaCount(process.env.SYSTEM_REPLICAS);
// The services the gateway resolves itself; the others keep one container whatever the count.
const REPLICATED: ReadonlySet<AppService> = new Set(['api', 'inventory-service', 'order-service']);

function replicaCount(value: string | undefined): number {
  const count = Number(value ?? 1);
  if (!Number.isInteger(count) || count < 1)
    throw new Error(`SYSTEM_REPLICAS must be a whole number >= 1, got ${value}`);
  return count;
}
// Covers the saga worker's longest reconnect backoff (30s plus jitter).
const RESTORE_MS = 60_000;

// Each service's Railway preDeployCommand.
const PRE_DEPLOY: Record<AppService, string[]> = {
  api: ['npm', 'run', 'db:migrate:prod'],
  'user-service': ['node', 'dist/database/migrate-cli.js'],
  'inventory-service': ['node', 'dist/database/pre-deploy-cli.js'],
  'payment-service': ['node', 'dist/database/migrate-cli.js'],
  'order-service': ['node', 'dist/database/migrate-cli.js'],
};

export type ServiceName = AppService | 'gateway' | 'temporal' | 'id-service';

// Dependencies first, so a restored service finds what its readiness checks.
const RESTORE_ORDER: ServiceName[] = [
  'temporal',
  'id-service',
  'user-service',
  'api',
  'gateway',
  'inventory-service',
  'payment-service',
  'order-service',
];

type Env = Record<string, string>;

interface Slot {
  /** One per replica. */
  containers: StartedTestContainer[];
  /** A fresh container of the service, the way a redeploy brings one up. */
  launch: (env: Env) => Promise<StartedTestContainer>;
  replicas: number;
  env: Env;
  overridden: boolean;
  /** Stopped and removed by a recreate whose launch then failed. */
  removed: boolean;
}

type ProxyName = 'order-to-inventory' | 'order-to-payment' | 'order-to-smtp';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- scenarios read whatever shape a route answers
export interface HttpResult<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export interface Buyer {
  email: string;
  token: string;
  userId: string;
}

export interface PaymentRefundRow {
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  requested_by: string;
  amount_minor: number;
  provider_refund_id: string | null;
  covered_refund_ids: string[];
  failure_reason: string | null;
  owed_minor: number | null;
  settled_by: string | null;
  settled_minor: number | null;
}

export function buildImages(): Promise<unknown> {
  return Promise.all([
    buildIdServiceAndGatewayImages(),
    ...Object.values(APP_IMAGES).map(({ dockerfile, tag }) => buildImage(dockerfile, tag)),
    buildImage(TEMPORAL_IMAGE.dockerfile, TEMPORAL_IMAGE.tag),
  ]);
}

/** Every service of the checkout in containers on one network, wired as on Railway. */
export class CheckoutStack {
  readonly stripe: FakeStripeControl;
  /** Every variant the public catalog lists, each seeded with stock. */
  skus: string[] = [];
  private readonly env: Record<AppService, Env>;
  private readonly slots = new Map<ServiceName, Slot>();
  private readonly infra: StartedTestContainer[] = [];
  private readonly pools = new Map<Database, Pool>();
  private postgres!: StartedTestContainer;
  private redis!: StartedTestContainer;
  private mailpit!: StartedTestContainer;
  private fakeStripe!: StartedTestContainer;
  private toxiproxy!: Toxiproxy;
  private sagaObserver?: SagaObserver;

  private constructor(
    private readonly network: StartedNetwork,
    readonly secrets: StackSecrets,
  ) {
    this.env = serviceEnv(secrets);
    this.stripe = new FakeStripeControl(() => this.urlOf(this.fakeStripe, FAKE_STRIPE_PORT));
  }

  static async start(): Promise<CheckoutStack> {
    await buildImages();
    const stack = new CheckoutStack(await new Network().start(), stackSecrets());
    try {
      await stack.boot();
    } catch (error) {
      // The boot error is the one worth seeing; Ryuk reaps whatever the stop leaves behind.
      await stack.stop().catch(() => undefined);
      throw error;
    }
    return stack;
  }

  private async boot(): Promise<void> {
    let etcd: StartedTestContainer;
    [this.postgres, this.redis, this.mailpit, etcd] = await Promise.all([
      this.startPostgres(),
      this.startRedis(),
      this.startMailpit(),
      startIdEtcd(this.network),
    ]);
    this.infra.push(this.postgres, this.redis, this.mailpit, etcd);

    await Promise.all([
      this.launch('temporal', this.temporalEnv(), (env) => this.temporalContainer(env).start()),
      this.launch('id-service', { LOG_LEVEL: 'warn' }, async (env) => (await startReplicas(this.network, 1, env))[0]),
      ...(Object.keys(PRE_DEPLOY) as AppService[]).map((app) => this.runOnce(app, PRE_DEPLOY[app])),
    ]);
    await this.runOnce('api', ['node', 'dist/shared/infrastructure/database/seed.js']);
    await Promise.all([this.launchApp('api'), this.launchApp('user-service')]);
    await this.launch('gateway', this.gatewayEnv(), (env) => this.gatewayContainer(env).start());

    await this.runOnce('inventory-service', ['node', 'dist/database/seed-stock.js']);
    this.skus = await this.catalogVariantIds();
    const [{ count }] = await this.sql<{ count: number }>(
      'inventory',
      'select count(*)::int as count from stock_levels',
    );
    if (this.skus.length === 0 || count !== this.skus.length) {
      throw new Error(`stock seed: ${count} stock levels for ${this.skus.length} catalog variants`);
    }

    [this.fakeStripe, this.toxiproxy] = await Promise.all([
      startFakeStripe(this.network, { PAYMENT_WEBHOOK_SECRET: this.secrets.webhookSecret }),
      startToxiproxy(this.network, [
        {
          name: 'order-to-inventory',
          listenPort: TOXIPROXY_PORTS.inventory,
          upstream: `inventory-service:${APP_PORT}`,
        },
        { name: 'order-to-payment', listenPort: TOXIPROXY_PORTS.payment, upstream: `payment-service:${APP_PORT}` },
        { name: 'order-to-smtp', listenPort: TOXIPROXY_PORTS.smtp, upstream: 'mailpit:1025' },
      ]),
    ]);
    this.infra.push(this.fakeStripe, this.toxiproxy.container);
    await this.launchApp('inventory-service');
    await this.launchApp('payment-service');
    await this.launchApp('order-service');
    this.sagaObserver = await SagaObserver.connect(this.address('temporal', TEMPORAL_PORT));
  }

  async stop(): Promise<void> {
    await this.sagaObserver?.close();
    await Promise.allSettled([...this.pools.values()].map((pool) => pool.end()));
    await Promise.allSettled([...this.slots.values()].flatMap(({ containers }) => containers.map((c) => c.stop())));
    await Promise.allSettled(this.infra.map((container) => container.stop()));
    await this.network.stop();
  }

  // --- lifecycle -------------------------------------------------------------------------------
  // A service-wide fault takes every replica of the service; killReplica takes one.

  /** SIGKILL: no shutdown hook runs, and the containers stay to be started again. */
  async killService(name: ServiceName): Promise<void> {
    await Promise.all(this.slot(name).containers.map((_, replica) => this.killReplica(name, replica)));
  }

  async killReplica(name: ServiceName, replica: number): Promise<void> {
    const client = await getContainerRuntimeClient();
    await client.container.getById(this.replica(name, replica).getId()).kill({ signal: 'SIGKILL' });
  }

  /** SIGTERM, with the grace Railway gives a draining deployment. */
  async stopService(name: ServiceName, graceMs = 30_000): Promise<void> {
    const client = await getContainerRuntimeClient();
    await Promise.all(
      this.slot(name).containers.map((container) =>
        client.container.stop(client.container.getById(container.getId()), { timeout: graceMs }),
      ),
    );
  }

  /** The same containers again; ports are re-read, since Docker maps new ones on every start. */
  async startService(name: ServiceName): Promise<void> {
    await Promise.all(this.slot(name).containers.map((container) => container.restart()));
    if (name === 'temporal') {
      await this.sagaObserver?.close();
      this.sagaObserver = await SagaObserver.connect(this.address('temporal', TEMPORAL_PORT));
    }
  }

  /** New containers with `overrides` on top of the service's env, ready by their own healthcheck. */
  async recreateService(name: ServiceName, overrides: Env): Promise<void> {
    const slot = this.slot(name);
    if (!slot.removed) await Promise.all(slot.containers.map((container) => container.stop({ timeout: 30_000 })));
    slot.removed = true;
    slot.containers = await this.launchReplicas(slot.launch, { ...slot.env, ...overrides }, slot.replicas);
    slot.removed = false;
    slot.overridden = Object.entries(overrides).some(([key, value]) => slot.env[key] !== value);
  }

  /** Back to the stack every scenario starts from: no toxics, a clean fake, every replica up. */
  async restore(): Promise<void> {
    await this.toxiproxy.clearToxics();
    await this.stripe.reset();
    for (const name of RESTORE_ORDER) {
      const slot = this.slots.get(name);
      if (slot === undefined) continue;
      if (slot.overridden || slot.removed) {
        await this.recreateService(name, {});
        continue;
      }
      const stopped = [];
      for (const container of slot.containers) if (!(await this.containerRunning(container))) stopped.push(container);
      if (stopped.length === slot.containers.length) await this.startService(name);
      else await Promise.all(stopped.map((container) => container.restart()));
    }
    // A scenario that failed midway can leave the saga worker reconnecting; the next must not start on it.
    await Promise.all(
      this.slot('order-service').containers.map((container, replica) =>
        waitFor(
          async () => (await request('GET', `${this.urlOf(container, APP_PORT)}/health/ready`, {})).status,
          (status) => status === 200,
          RESTORE_MS,
          `order-service replica ${replica} ready`,
        ),
      ),
    );
    await this.waitForSagaWorker();
  }

  /**
   * Temporal answering is not enough: after an outage each poller of the saga worker comes back on
   * its own backoff, and a cancel needs the activity one. Paced, as each scrape spends visibility calls.
   * Every replica's engine must be up, since any of them may be handed the next request.
   */
  async waitForSagaWorker(): Promise<void> {
    const pollers = (samples: MetricSample[], type: string) =>
      metricSum(samples, 'checkout_saga_task_queue_pollers', (labels) => labels.task_type === type);
    await waitFor(
      async () => {
        const samples = await this.scrapeOrderMetrics();
        return {
          up: metricSum(samples, 'checkout_saga_engine_up'),
          workflow: pollers(samples, 'workflow'),
          activity: pollers(samples, 'activity'),
        };
      },
      ({ up, workflow, activity }) => up === this.slot('order-service').replicas && workflow > 0 && activity > 0,
      RESTORE_MS,
      'saga worker polling',
      1_000,
    );
  }

  addToxic(proxy: ProxyName, toxic: Toxic): Promise<void> {
    return this.toxiproxy.addToxic(proxy, toxic);
  }

  clearToxics(): Promise<void> {
    return this.toxiproxy.clearToxics();
  }

  setStripeFault(fault: StripeFault): Promise<void> {
    return this.stripe.setFault(fault);
  }

  // --- buyers ----------------------------------------------------------------------------------

  /** A new account, signed in, with `quantity` of `skuId` in its cart. */
  async buyer(skuId = this.skus[0], quantity = 1): Promise<Buyer> {
    const buyer = await this.signIn(await this.register('buyer'));
    expectStatus(await this.public('POST', '/cart/items', { token: buyer.token, body: { skuId, quantity } }), 200);
    return buyer;
  }

  /**
   * A new account promoted in the users database, then signed in: the role is read at login, and the
   * user-service image has no tooling to grant one.
   */
  async admin(): Promise<Buyer> {
    const account = await this.register('admin');
    const promoted = await this.sql('users', `update users set role = 'ADMIN' where email = $1 returning id`, [
      account.email,
    ]);
    if (promoted.length !== 1) throw new Error(`no user ${account.email} to promote`);
    return this.signIn(account);
  }

  refund(admin: Buyer, orderId: string): Promise<HttpResult> {
    return this.public('POST', `/admin/orders/${orderId}/refund`, { token: admin.token });
  }

  settleRefund(admin: Buyer, orderId: string, amountMinor: number): Promise<HttpResult> {
    return this.public('POST', `/admin/orders/${orderId}/refund/settlement`, {
      token: admin.token,
      body: { amountMinor, note: 'bank transfer' },
    });
  }

  async paymentRefund(orderId: string): Promise<PaymentRefundRow | undefined> {
    const rows = await this.sql<PaymentRefundRow>(
      'payment',
      `select status, requested_by::text, amount_minor::int, provider_refund_id, covered_refund_ids, failure_reason,
              owed_minor::int, settled_by::text, settled_minor::int
       from payment_refunds where order_id = $1`,
      [orderId],
    );
    return rows[0];
  }

  async outboxPayloads(orderId: string, eventType: string): Promise<Record<string, unknown>[]> {
    const rows = await this.sql<{ payload: Record<string, unknown> }>(
      'orders',
      'select payload from outbox where aggregate_id = $1 and event_type = $2 order by id',
      [orderId, eventType],
    );
    return rows.map((row) => row.payload);
  }

  /**
   * The event published once more under a new message id, which no inbox has claimed: what a
   * producer that wrote the same fact twice would leave for its relay.
   */
  async republish(db: Database, outboxId: string): Promise<string> {
    const [row] = await this.sql<{ id: string }>(
      db,
      `insert into outbox (id, aggregate_type, aggregate_id, event_type, payload, traceparent)
       select (select max(id) + 1 from outbox), aggregate_type, aggregate_id, event_type, payload, traceparent
       from outbox where id = $1
       returning id::text`,
      [outboxId],
    );
    if (!row) throw new Error(`no outbox row ${outboxId} in ${db}`);
    return row.id;
  }

  private async register(role: string): Promise<{ email: string; password: string }> {
    const email = `${role}-${randomBytes(6).toString('hex')}@system-test.invalid`;
    const password = `pw-${randomBytes(12).toString('hex')}`;
    expectStatus(await this.public('POST', '/auth/register', { body: { email, password } }), 201);
    return { email, password };
  }

  private async signIn({ email, password }: { email: string; password: string }): Promise<Buyer> {
    const login = expectStatus(await this.public('POST', '/auth/login', { body: { email, password } }), 200);
    const token = login.body.accessToken as string;
    const { sub } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { sub: string };
    return { email, token, userId: sub };
  }

  checkout(buyer: Buyer, idempotencyKey: string = randomUUID()): Promise<HttpResult> {
    return this.public('POST', '/orders', { token: buyer.token, headers: { 'idempotency-key': idempotencyKey } });
  }

  pay(buyer: Buyer, orderId: string): Promise<HttpResult<{ paymentId: string; providerSessionId: string }>> {
    return this.public('POST', `/orders/${orderId}/pay`, { token: buyer.token });
  }

  cancel(buyer: Buyer, orderId: string): Promise<HttpResult> {
    return this.public('POST', `/orders/${orderId}/cancel`, { token: buyer.token });
  }

  authorize(sessionId: string, options: { deliverWebhook: boolean }) {
    return this.stripe.authorize(sessionId, options);
  }

  deliverWebhook(sessionId: string) {
    return this.stripe.deliverWebhook(sessionId);
  }

  /** Through the gateway, as a client sees it. */
  public(
    method: string,
    path: string,
    options: { token?: string; body?: unknown; headers?: Env } = {},
  ): Promise<HttpResult> {
    return request(method, `${this.url('gateway', GATEWAY_PORT)}${path}`, options);
  }

  /** Straight to a service, past the gateway: how the harness reaches /internal and /metrics. */
  direct(
    name: AppService,
    method: string,
    path: string,
    options: { token?: string; body?: unknown; headers?: Env } = {},
  ): Promise<HttpResult> {
    return request(method, `${this.url(name)}${path}`, options);
  }

  // --- probes ----------------------------------------------------------------------------------

  async sql<T = Record<string, unknown>>(db: Database, text: string, params: unknown[] = []): Promise<T[]> {
    let pool = this.pools.get(db);
    if (pool === undefined) {
      pool = new Pool({
        connectionString: databaseUrl(this.secrets, db, this.postgres.getHost(), this.postgres.getMappedPort(5432)),
        max: 2,
      });
      this.pools.set(db, pool);
    }
    return (await pool.query(text, params)).rows as T[];
  }

  async orderStatus(orderId: string): Promise<string | undefined> {
    return (await this.sql<{ status: string }>('orders', 'select status from orders where id = $1', [orderId]))[0]
      ?.status;
  }

  async inventoryHeader(orderId: string): Promise<string | undefined> {
    const rows = await this.sql<{ status: string }>(
      'inventory',
      'select status from reservation_orders where order_id = $1',
      [orderId],
    );
    return rows[0]?.status;
  }

  async paymentHeader(orderId: string): Promise<string | undefined> {
    const rows = await this.sql<{ status: string }>(
      'payment',
      'select status from payment_orders where order_id = $1',
      [orderId],
    );
    return rows[0]?.status;
  }

  waitForOrderStatus(orderId: string, status: string, timeoutMs: number): Promise<unknown> {
    return waitFor(
      () => this.orderStatus(orderId),
      (s) => s === status,
      timeoutMs,
      `order ${orderId} ${status}`,
    );
  }

  waitForInventoryHeader(orderId: string, status: string, timeoutMs = 15_000): Promise<unknown> {
    return waitFor(
      () => this.inventoryHeader(orderId),
      (s) => s === status,
      timeoutMs,
      `stock of ${orderId} ${status}`,
    );
  }

  waitForPaymentHeader(orderId: string, status: string, timeoutMs = 15_000): Promise<unknown> {
    return waitFor(
      () => this.paymentHeader(orderId),
      (s) => s === status,
      timeoutMs,
      `payment of ${orderId} ${status}`,
    );
  }

  get saga(): SagaObserver {
    if (this.sagaObserver === undefined) throw new Error('the stack is not up');
    return this.sagaObserver;
  }

  /** Every running replica's samples, each labelled with its `replica`: sum a counter, take the max of a gauge. */
  async scrapeMetrics(name: AppService): Promise<MetricSample[]> {
    const scrapes = await Promise.all(
      this.slot(name).containers.map(async (container, replica) => {
        if (!(await this.containerRunning(container))) return [];
        const url = `${this.urlOf(container, APP_PORT)}/metrics`;
        const res = expectStatus(await request('GET', url, { token: this.secrets.metricsToken }), 200);
        return parseMetrics(res.body as string).map((sample) => ({
          ...sample,
          labels: { ...sample.labels, replica: String(replica) },
        }));
      }),
    );
    return scrapes.flat();
  }

  scrapeOrderMetrics(): Promise<MetricSample[]> {
    return this.scrapeMetrics('order-service');
  }

  mailsTo(email: string) {
    return mailsTo(this.urlOf(this.mailpit, 8025), email);
  }

  queueJobs(queue: string, name: string): Promise<QueuedJob[]> {
    return queueJobs({ host: this.redis.getHost(), port: this.redis.getMappedPort(6379) }, queue, name);
  }

  url(name: ServiceName, port = APP_PORT): string {
    return `http://${this.address(name, port)}`;
  }

  // --- wiring ----------------------------------------------------------------------------------

  /** The first replica's: how the harness reaches a service's /internal and /health. */
  private address(name: ServiceName, port: number): string {
    const container = this.replica(name, 0);
    return `${container.getHost()}:${container.getMappedPort(port)}`;
  }

  private urlOf(container: StartedTestContainer, port: number): string {
    return `http://${container.getHost()}:${container.getMappedPort(port)}`;
  }

  private slot(name: ServiceName): Slot {
    const slot = this.slots.get(name);
    if (slot === undefined) throw new Error(`${name} is not part of the stack`);
    return slot;
  }

  private replica(name: ServiceName, replica: number): StartedTestContainer {
    const container = this.slot(name).containers[replica];
    if (container === undefined) throw new Error(`${name} has no replica ${replica}`);
    return container;
  }

  private async containerRunning(container: StartedTestContainer): Promise<boolean> {
    const client = await getContainerRuntimeClient();
    return (await client.container.inspect(client.container.getById(container.getId()))).State.Running;
  }

  private async launch(name: ServiceName, env: Env, launch: Slot['launch'], replicas = 1): Promise<void> {
    const containers = await this.launchReplicas(launch, env, replicas);
    this.slots.set(name, { containers, launch, replicas, env, overridden: false, removed: false });
  }

  private launchReplicas(launch: Slot['launch'], env: Env, replicas: number): Promise<StartedTestContainer[]> {
    return Promise.all(Array.from({ length: replicas }, () => launch(env)));
  }

  private launchApp(app: AppService): Promise<void> {
    const replicas = REPLICATED.has(app) ? SYSTEM_REPLICAS : 1;
    return this.launch(
      app,
      this.env[app],
      (env) =>
        new GenericContainer(APP_IMAGES[app].tag)
          .withNetwork(this.network)
          .withNetworkAliases(app)
          .withEnvironment(env)
          .withExposedPorts(APP_PORT)
          .withWaitStrategy(Wait.forHttp('/health/ready', APP_PORT))
          .withStartupTimeout(120_000)
          .start(),
      replicas,
    );
  }

  private async runOnce(app: AppService, command: string[]): Promise<void> {
    await new GenericContainer(APP_IMAGES[app].tag)
      .withNetwork(this.network)
      .withEnvironment(this.env[app])
      .withCommand(command)
      .withWaitStrategy(Wait.forOneShotStartup())
      .withStartupTimeout(180_000)
      .start();
  }

  private startPostgres(): Promise<StartedTestContainer> {
    return (
      new GenericContainer('postgres:16-alpine')
        .withNetwork(this.network)
        .withNetworkAliases('postgres')
        .withEnvironment({ POSTGRES_USER: PG_USER, POSTGRES_PASSWORD: this.secrets.pgPassword, POSTGRES_DB: 'api' })
        // Five services' pools plus Temporal's on one server.
        .withCommand(['postgres', '-c', 'max_connections=300'])
        .withCopyContentToContainer([
          {
            content: DATABASES.filter((db) => db !== 'api')
              .map((db) => `CREATE DATABASE ${db};`)
              .join('\n'),
            target: '/docker-entrypoint-initdb.d/databases.sql',
          },
        ])
        .withExposedPorts(5432)
        // The init server logs it once before restarting on TCP.
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
    );
  }

  private startRedis(): Promise<StartedTestContainer> {
    return (
      new GenericContainer('redis:7-alpine')
        .withNetwork(this.network)
        .withNetworkAliases('redis')
        // The services refuse a Redis that can lose session epochs or queued jobs.
        .withCommand(['redis-server', '--appendonly', 'yes', '--appendfsync', 'always'])
        .withExposedPorts(6379)
        .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
        .start()
    );
  }

  private startMailpit(): Promise<StartedTestContainer> {
    return new GenericContainer('axllent/mailpit:v1.31.1')
      .withNetwork(this.network)
      .withNetworkAliases('mailpit')
      .withExposedPorts(8025)
      .withWaitStrategy(Wait.forHttp('/api/v1/info', 8025))
      .start();
  }

  private temporalEnv(): Env {
    return {
      DB: 'postgres12',
      DB_PORT: '5432',
      POSTGRES_SEEDS: 'postgres',
      POSTGRES_USER: PG_USER,
      POSTGRES_PWD: this.secrets.pgPassword,
      BIND_ON_IP: '0.0.0.0',
      NUM_HISTORY_SHARDS: '4',
      TEMPORAL_NAMESPACE: 'jcool',
      TEMPORAL_NAMESPACE_RETENTION: '1d',
    };
  }

  private temporalContainer(env: Env): GenericContainer {
    return (
      new GenericContainer(TEMPORAL_IMAGE.tag)
        .withNetwork(this.network)
        .withNetworkAliases('temporal')
        .withEnvironment(env)
        .withExposedPorts(TEMPORAL_PORT)
        // The entrypoint creates the search attributes last, as compose's healthcheck relies on. Matching
        // can still be out of its ring then: back on a new IP it first waits out ringpop's 30s join limit
        // against its old address, so a task queue lookup has to answer as well.
        .withWaitStrategy(
          Wait.forSuccessfulCommand(
            'temporal --address 127.0.0.1:7233 operator search-attribute list --namespace jcool | grep -q CheckoutDeadlineAt' +
              ' && temporal --address 127.0.0.1:7233 task-queue describe --namespace jcool --task-queue readiness-probe',
          ),
        )
        .withStartupTimeout(180_000)
    );
  }

  private gatewayEnv(): Env {
    return {
      PORT: String(GATEWAY_PORT),
      API_UPSTREAM_HOST: 'api',
      API_UPSTREAM_PORT: String(APP_PORT),
      AUTH_UPSTREAM: `user-service:${APP_PORT}`,
      AUTH_UPSTREAM_REQUIRED: 'true',
      INVENTORY_UPSTREAM_HOST: 'inventory-service',
      INVENTORY_UPSTREAM_PORT: String(APP_PORT),
      PAYMENT_UPSTREAM: `payment-service:${APP_PORT}`,
      ORDER_UPSTREAM_HOST: 'order-service',
      ORDER_UPSTREAM_PORT: String(APP_PORT),
      ID_LB_PORT: '4000',
      ID_SERVICE_HOST: 'id-service',
      ID_SERVICE_PORT: String(APP_PORT),
      TRUSTED_PROXY_CIDRS: '',
      CHECKOUT_WRITE_FREEZE: 'false',
      GATEWAY_SHUTDOWN_DELAY: '0s',
      // Zero would be an endless grace period to Caddy.
      GATEWAY_GRACE_PERIOD: '1ms',
    };
  }

  // Railway's healthcheck for the gateway, which is the api's readiness behind it.
  private gatewayContainer(env: Env): GenericContainer {
    return new GenericContainer(GATEWAY_IMAGE)
      .withNetwork(this.network)
      .withNetworkAliases('gateway')
      .withEnvironment(env)
      .withExposedPorts(GATEWAY_PORT, 4000)
      .withWaitStrategy(Wait.forHttp('/health/ready', GATEWAY_PORT))
      .withStartupTimeout(60_000);
  }

  private async catalogVariantIds(): Promise<string[]> {
    const ids: string[] = [];
    for (let page = 1, totalPages = 1; page <= totalPages; page++) {
      const res = expectStatus(await this.public('GET', `/products?page=${page}&pageSize=100`), 200);
      totalPages = res.body.totalPages;
      for (const product of res.body.items as { variants: { id: string }[] }[]) {
        ids.push(...product.variants.map((variant) => variant.id));
      }
    }
    return ids;
  }
}

async function request(
  method: string,
  url: string,
  { token, body, headers = {} }: { token?: string; body?: unknown; headers?: Env },
): Promise<HttpResult> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  if (res.headers.get('content-type')?.includes('json')) parsed = JSON.parse(text);
  return { status: res.status, body: parsed, headers: res.headers };
}

export function expectStatus<T extends HttpResult>(res: T, status: number): T {
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
  return res;
}

/** Polls until `done`, failing with the last value seen. */
export async function waitFor<T>(
  probe: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs: number,
  what: string,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  for (;;) {
    last = await probe();
    if (done(last)) return last;
    if (Date.now() > deadline) throw new Error(`${what}: still ${JSON.stringify(last)} after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

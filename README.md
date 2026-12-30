# JCool E-commerce Backend

A single-store e-commerce backend: a NestJS modular monolith plus five services extracted from it, each with its own Postgres. It is built to get the hard parts of commerce right — **never oversell, never double-charge, never lose an event when a process or a machine dies** — and to prove it with tests that kill services mid-checkout.

<p>
  <a href="https://github.com/jCool10/jcool-ecommerce-backend/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jCool10/jcool-ecommerce-backend/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white">
  <img alt="NestJS" src="https://img.shields.io/badge/NestJS-E0234E?logo=nestjs&logoColor=white">
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white">
  <img alt="Redis" src="https://img.shields.io/badge/Redis-DC382D?logo=redis&logoColor=white">
  <img alt="Temporal" src="https://img.shields.io/badge/Temporal-000000">
</p>

**The live deployment is paused.** Everything below runs on one machine: [Quick start](#quick-start).

## What this is

A backend for a **single-store** shop, not a multi-vendor marketplace. It began as one NestJS process split into bounded contexts behind a boundary the build enforces, so that each context could later leave as bounded work rather than a rewrite. Identity, id minting, stock, payment and checkout have since left; Product, Cart and Media remain in the monolith.

Four invariants drive nearly every design decision:

| Invariant | How it holds |
| --- | --- |
| **Never oversell** | Stock is held in the inventory-service's own transaction, fenced per order, with three Postgres `CHECK` constraints as the backstop |
| **Never double-charge** | A client `Idempotency-Key`, a unique index on active payments, webhook dedup, and a manual-capture charge captured once, only after its stock has committed |
| **Money and stock stay consistent with order state** | A Temporal saga is the order's only writer; every step before the capture is compensated (release the stock, void the card hold) until it lands, and an admin's refund returns the money first, then the stock |
| **The order is the transaction source of truth** | Each line snapshots its price and name, so a later reprice cannot move a placed order |

**Not in scope, deliberately:** multi-vendor, shipping and fulfilment, taxes, more than one currency, and automatic or partial refunds. An admin can fully refund a `PAID` order. Where a guarantee is weaker than it looks, [Known limits](#known-limits) says so.

### Would I build a real shop this way?

No. For one store I would keep the modular monolith and the outbox: one database makes stock, order and idempotency key a single transaction, and most of what the saga does here disappears. Only the payment provider stays outside that transaction, and the outbox with a reconcile job covers it.

The split and Temporal are here to learn, and to show, what they cost: a Try that times out after it held stock, a card authorized for an order that already expired, a service killed between the commit and the capture. I would extract a service when a team or a scaling limit asked for it, and the boundaries in the monolith are what would make that affordable.

## Architecture

Six Node services, a Caddy gateway and a self-hosted Temporal server, built to deploy on Railway. Each service owns its database and shares no table and no foreign key with another. The public domain is on the gateway, which is the only way in: the api has no domain of its own ([RUNBOOK](./RUNBOOK.md#put-the-gateway-in-front-of-the-api)).

```mermaid
flowchart LR
  Client([Client]) --> GW[gateway<br/>Caddy]
  GW -- "/auth, JWKS" --> US[user-service]
  GW -- "/admin/inventory*" --> INV[inventory-service]
  GW -- "/webhooks/payment" --> PAY[payment-service]
  GW -- "/orders*, /admin/orders*" --> ORD[order-service]
  GW -- "everything else" --> API[api]
  US --- USDB[(user Postgres)]
  INV --- INVDB[(inventory Postgres)]
  PAY --- PAYDB[(payment Postgres)]
  ORD --- ORDDB[(order Postgres)]
  API --- APIDB[(api Postgres<br/>+ Elasticsearch, S3)]
  ORD -- "Try / commit / release" --> INV
  ORD -- "session / capture / cancel" --> PAY
  ORD -- "cart lines, SKU views" --> API
  ORD -- "session epoch, buyer address" --> US
  ORD <-- "CheckoutSaga" --> TMP[Temporal<br/>+ temporal-postgres]
  PAY -- "payment.authorized" --> OE{{order-events}}
  ORD -- "order.*" --> OE
  OE --> ORD
  API -- "catalog.*" --> AE{{api-events}}
  AE --> API
  PAY <-- "sessions, webhook" --> Stripe([Stripe])
```

| Service | Owns |
| --- | --- |
| [api](./apps/api/README.md) | The modular monolith: catalog and search, cart, media uploads |
| [user-service](./apps/user-service/README.md) | `/auth`, sessions, ES256 token signing and the JWKS |
| [inventory-service](./apps/inventory-service/README.md) | Stock levels and the checkout's TCC holds |
| [payment-service](./apps/payment-service/README.md) | Payments, the Stripe integration and its webhook |
| [order-service](./apps/order-service/README.md) | Orders and the checkout saga's Temporal worker |
| [id-service](./apps/id-service/README.md) | 63-bit snowflake ids for every service, three replicas leasing node ids from etcd |
| gateway | Caddy: public routing as drawn, and the private load balancer over the id-service |

Queues are BullMQ on a shared Redis, which also carries session epochs and the token denylist. Internal routes answer `404` from outside, and each one admits named callers by a token of their own. Stripe, S3 and SMTP are the only systems outside the project. Inside each service, Clean Architecture layering is enforced in CI by `pnpm arch:check`. The boundaries, the layering contract and every durable decision with its rejected alternatives: [system-architecture.md](./docs/system-architecture.md).

## Engineering highlights

The parts worth reading the code for. The full write-up, with the file behind each, is [engineering-highlights.md](./docs/engineering-highlights.md).

- **No oversell under contention** — stock is held inside the inventory-service's own transaction, under a row lock, a version CAS or an availability-guarded `UPDATE` picked by config, and fenced per order so a late Try holds nothing. [code](./apps/inventory-service/src/modules/inventory/application/inventory-participant.service.ts) · [test](./apps/inventory-service/test/integration/reservations-oversell.e2e-spec.ts)
- **Checkout across services** — a Temporal saga with stock and payment as TCC participants. Capture under Stripe manual capture is the pivot: everything before it is undone by a release and a void. [code](./apps/order-service/src/modules/order/domain/checkout-saga.ts) · [test](./apps/order-service/test/integration/checkout-saga-cancel.e2e-spec.ts)
- **Duplicate checkout requests** — an idempotency gate replays the first answer, and a unique index on `(user_id, idempotency_key)` backs it up; a key reused with another body is `422`. [code](./apps/order-service/src/modules/order/interface/idempotency.interceptor.ts)
- **No lost events** — a transactional outbox relayed with `FOR UPDATE SKIP LOCKED`, and an inbox claim committed in the same transaction as the effect: at-least-once delivery, exactly-once effect. Redis writes each job to disk before it answers, so a power cut loses none; a lost Redis disk would, since it has no replica. [code](./packages/messaging/src/queue/domain-event.processor.ts)
- **Search that follows Postgres** — catalog events reach Elasticsearch through the outbox and land as externally versioned writes, so a stale or reordered delivery is refused. [code](./apps/api/src/modules/product/application/catalog/services/product-search-sync.service.ts) · [decision](./docs/system-architecture.md#search-index-consistency)
- **Thundering herd** — a stale-while-revalidate cache behind a Redis single-flight rebuild lock; with Redis down, lookups in one process share a single Postgres read, and the rate limiter counts in process instead of failing the request. [code](./apps/api/src/shared/cache/swr-cache.service.ts)
- **Overload** — the api sheds requests past 48 in flight with `503` and `Retry-After` before Nest runs, counting a request whose client hung up for as long as its handler works, and the gateway caps each upstream's connections. [code](./packages/platform/src/resilience/load-shedding.middleware.ts)
- **Immediate token revocation** — stateless ES256 tokens are re-checked per request against a Redis denylist, by token and by session, and a per-user epoch, so ending one session stops its access token on the next request; a reused refresh token revokes its whole family. [code](./packages/auth-verifier/src/access-token.verifier.ts)
- **63-bit ids** — `45 ts │ 8 node │ 10 seq` in a Postgres `bigint`, minted by a leased id-service and carried as a string past JSON's 53 bits. [code](./packages/id-codec/src/snowflake.codec.ts)
- **Alerts as code** — burn-rate SLOs and saga alerts with `promtool` tests that pin both firing and clearing, and one trace from the HTTP request through the outbox to the consumer. [rules](./infra/prometheus/rules) · [tests](./infra/prometheus/tests)

## Testing

Integration tests run each service against real Postgres, Redis, MinIO, Elasticsearch, Temporal and SMTP through Testcontainers, with no database mocks. The other services are stubs held to the same contract cases as the real ones, so no-oversell is proven in the inventory-service's own suite, and the whole checkout across real services only in the system test.

| Tier | What it covers | Run |
| --- | --- | --- |
| Unit | Domain rules, state machines, and the failure paths no e2e can stage; hermetic | `pnpm test` |
| Integration | Each app wired to real infrastructure; needs Docker | `pnpm test:e2e` |
| System | Production images on a Docker network; local only | `pnpm turbo run test:system --concurrency=1` |

The tests to open first: [twenty orders race for the last unit](./apps/inventory-service/test/integration/reservations-oversell.e2e-spec.ts), [a cancel racing the card authorization ends one way](./apps/order-service/test/integration/checkout-saga-cancel.e2e-spec.ts), [a saga converges through a Temporal outage](./apps/order-service/test/integration/checkout-saga-temporal.e2e-spec.ts), and the [system test](./apps/order-service/test/system/checkout-fault.system-spec.ts) that kills services mid-saga against a fake Stripe and checks the invariants across the databases.

CI runs `lint:check` → `typecheck` → `arch:check` → `railway:check-flip-vars` → `pnpm audit` → `build` → Prometheus rule tests, beside coverage-floored unit and e2e jobs and a secret scan of the whole history. Coverage floors and tier rules: [code-standards.md](./docs/code-standards.md#tests).

## Quick start

Needs Node ≥ 22.9, pnpm, Docker and openssl.

```bash
pnpm install

# env templates, the root .env linked into apps/api, and a signing key for the user-service
cp .env.example .env
for app in user-service id-service inventory-service payment-service order-service; do
  cp apps/$app/.env.example apps/$app/.env
done
pnpm dev:link-env
printf 'JWT_ES256_PRIVATE_KEYS=dev-1:%s\n' \
  "$(openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 | awk '{printf "%s\\n", $0}')" \
  >> apps/user-service/.env

# infrastructure, then the gateway in front of the host
docker compose up -d postgres redis elasticsearch mailpit minio minio-init temporal id-etcd inventory-postgres payment-postgres order-postgres
docker compose --profile user-service up -d user-postgres
pnpm dev:gateway

# build, lift the id-service's etcd floors, migrate every database, seed the catalog
pnpm build
pnpm --filter @jcool/id-service lease:lift-floors --if-uninitialized
pnpm db:migrate
for app in user-service inventory-service payment-service order-service; do
  pnpm --filter @jcool/$app db:migrate
done
pnpm --filter @jcool/api db:seed

# every service on the host, with rebuild on change
pnpm dev

# in a second terminal, once the api answers: stock for every listed variant
pnpm --filter @jcool/inventory-service db:seed
```

Send requests to the gateway on <http://localhost:8080>. Each service that has public routes documents its own in Swagger: [catalog, cart and media](http://localhost:3000/docs), [auth](http://localhost:3002/auth/docs), [orders](http://localhost:3006/docs). Mail lands in Mailpit on <http://localhost:8025>.

**An admin account.** Register, open the verification link in Mailpit and press its button, then grant the role and log in again:

```bash
pnpm --filter @jcool/user-service users:set-role you@example.com ADMIN
```

**An order that reaches `PAID`** needs a Stripe test key. Without one the payment session is fabricated, so an order can be placed and cancelled but never paid. With the [Stripe CLI](https://docs.stripe.com/stripe-cli) logged in, `stripe listen --forward-to localhost:8080/webhooks/payment` prints a `whsec_…` secret; set it in `apps/payment-service/.env` beside the key, then restart `pnpm dev`. There is no storefront here, so the page Stripe returns the buyer to is a 404; the webhook is what settles the order.

```bash
STRIPE_SECRET_KEY=sk_test_…
STRIPE_SUCCESS_URL=http://localhost:3000/payments/success?session_id={CHECKOUT_SESSION_ID}
PAYMENT_WEBHOOK_SECRET=whsec_…
```

Every port, how `pnpm dev` rebuilds, the full stack in Compose, the local observability stack and every script: [local-development.md](./docs/local-development.md).

## Measured performance

k6 against the live deployment in September 2026, when it was still one process, from a single client in Vietnam. The round trip dominates: `GET /health/live`, which does no work, already costs about 305 ms. The point is how little the application adds above that floor.

| Route | Median at 1.5 req/s | Median at 50 req/s | p95 at 50 req/s |
| --- | ---: | ---: | ---: |
| `GET /health/live` (the floor) | 310.5 ms | 305.9 ms | 725.2 ms |
| `GET /products` (cached list) | 311.9 ms | 308.4 ms | 737.6 ms |
| `GET /products/:slug` (cached detail) | 310.4 ms | 307.7 ms | 646.3 ms |

A cached catalog read sits within about 1.5 ms of the floor, and a 32× rise in load left every median within about 5 ms. At 150 req/s offered, k6 got through about 81 req/s, and 28% of those requests were refused as `429` by the per-IP rate limit; that ceiling is not attributed to any one component. Method, caveats and the saturation run: [engineering-highlights.md](./docs/engineering-highlights.md#measured-performance).

On a local rig with every container capped (about 7 CPUs in all), one api replica on one CPU holds 200 cached catalog reads a second, images included, at a p99 of 67 to 118 ms; about two thirds of its CPU goes to signing image URLs, and without signing it holds 600. The whole checkout, payment included, holds 3 orders a second in seven runs of seven. At 4 it can collapse, at 5 it does in about half the runs, and at 10 the order-service runs out of CPU and refuses with `503` and `Retry-After`. Every audit still finds no lost payment and no oversold unit. [Runtime sizing](./docs/engineering-highlights.md#runtime-sizing) has the rules that follow, and [Local controlled rig](./docs/engineering-highlights.md#local-controlled-rig) the earlier breakpoint and stock-contention runs.

## Known limits

Stated plainly, because a reviewer will find them anyway. The reasoning behind each is in [system-architecture.md](./docs/system-architecture.md#known-limits).

- **Checkout holds 3 paid orders a second** on the capped local rig, where the order-service has 0.75 CPU. Above that a run can collapse and stay down until the load stops, because placements that time out are tried again. The cap that refuses the excess (`CHECKOUT_MAX_IN_FLIGHT`) and the Redis stock gate are built but off by default and not yet measured.
- **Alerts reach nobody yet.** The rules fire in Prometheus and Grafana, but no Alertmanager or contact point delivers them.
- **Backups are a manual `pg_dump`.** Nothing runs or checks them on a schedule.
- **Every write waits on the id-service.** No service mints ids in process, so a write answers `503` while the id-service is unreachable.
- **Order confirmation and refund mail are at-most-once.** A failed send is counted, not retried, because a retry could send up to eight.
- **Refunds are full, admin-initiated and Stripe-only; a refund Stripe fails is a person's job.** The order goes back to `PAID`, or stays `REFUNDED` when Stripe fails the refund after it had succeeded; the shop cannot retry it, so an alert fires until the money went back through Stripe or an admin recorded paying it by hand. Bank disputes are tracked, and block such a payment while they are open, but answering one is done in the Stripe dashboard.
- **A pending refund is checked at most hourly.** The run asks Stripe again with backoff capped at an hour, so an order can read `REFUNDING` for up to an hour after Stripe settles its refund, even when the `refund.*` webhook already settled the payment side.
- **Auth mail is sent synchronously, outside the outbox**, so its raw token never lands in Postgres.
- **Registering reveals whether an email has an account**, through its `409`. Login, password reset and resending the verification mail do not.
- **While an account is being guessed, its owner can log in only from a network they used before**; from a new one they wait up to 15 minutes or reset the password.
- **A refresh token replayed within 20 seconds of its rotation is refused without ending the session**, so that two tabs do not log each other out.
- **Checkout needs the api, stock, payment, the id-service and Temporal at once.** Temporal is one self-hosted server; while it is down, checkout and cancel answer `503` and catalog and cart keep serving.
- **The strongest checkout test runs locally only.** The fault-injecting system test needs several GB of RAM, so CI runs the integration tier instead.
- **Ids have hard ceilings.** The id `CHECK` is a floor, not a type, and 1024 ids per node-millisecond and 254 leasable nodes are real limits.
- **Search trails writes by about 1–2 s** and is not read-your-writes.
- **There is no API version prefix**; changes are additive-only.
- **Traces go to Grafana Cloud, sampled and scrubbed**; viewing one needs the Grafana Cloud login, and the user-service and the id-service appear only as their callers' client spans.

## Documentation

| To | Read |
| --- | --- |
| Understand why a boundary or decision is what it is | [system-architecture.md](./docs/system-architecture.md) |
| See the engineering detail behind each highlight | [engineering-highlights.md](./docs/engineering-highlights.md) |
| Run, test and script the system locally | [local-development.md](./docs/local-development.md) |
| Change the code and get the change accepted | [code-standards.md](./docs/code-standards.md) |
| Find where something lives | [codebase-summary.md](./docs/codebase-summary.md) |
| Look up a domain term or business rule | [project-overview-pdr.md](./docs/project-overview-pdr.md) |
| Change how or where it deploys | [deployment-guide.md](./docs/deployment-guide.md) |
| Operate the live system | [RUNBOOK.md](./RUNBOOK.md) |
| Call or configure one service | Its README, linked in the service table above |
| Check a route's exact request and response | `/docs` (Swagger UI) |

What is documented where, and the rules for changing it: [docs/README.md](./docs/README.md).

## License

[MIT](./LICENSE)

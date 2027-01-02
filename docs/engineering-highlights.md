# Engineering highlights

The parts worth reading the code for: each problem, the approach taken, and the file to open. The [README](../README.md#engineering-highlights) keeps a one-line summary of the strongest ones; the decisions behind them, with their rejected alternatives and revisit triggers, are in [system-architecture.md](./system-architecture.md). Paths under `apps/api/src/` are the api's; every other service is named in its path.

## Concurrency and consistency

| Problem | Approach | Where |
| --- | --- | --- |
| **Oversell under contention** | Three interchangeable strategies behind one port, picked by the inventory-service's `INVENTORY_LOCK_STRATEGY`: pessimistic `SELECT … FOR UPDATE`; a version CAS with bounded retry (`INVENTORY_OPTIMISTIC_MAX_RETRIES`, default 3); or conditional, which inserts the holds first and then runs one `UPDATE` per line guarded by the available quantity alone, so Trys on a hot SKU queue on its row lock, only a real shortfall refuses one, and the row stays locked only from that `UPDATE` to `COMMIT`. All three run inside the participant's Try, a local transaction fenced per order by a `reservation_orders` header, so a duplicate Try holds once and a Try arriving after its release holds nothing, which is what makes a Try that timed out on the wire safe to give up on. Three `CHECK` constraints (`ck_stock_on_hand_nonneg`, `ck_stock_reserved_nonneg`, `ck_stock_no_oversell`) make the database the final authority | `apps/inventory-service/src/modules/inventory/application/inventory-participant.service.ts`, `…/infrastructure/stock.repository.ts` |
| **Checkout across databases** | The order and its stock live in different databases, so checkout is ordered steps, not one transaction. The order-service inserts the order `RESERVING` with its price-snapshot lines and claims the idempotency key under a per-buyer advisory lock, then starts the saga, whose Try holds the stock in the inventory-service's own transaction; the saga then moves the order to `PENDING` and appends `order.placed`, and only then is the key frozen on the `201`. A shortfall leaves the order `REJECTED`, answered `409` and hidden from the buyer, with no key blocking the retry. A Try past its budget answers `503` with `Retry-After`, and its late hold is fenced off | `apps/order-service/src/modules/order/application/use-cases/checkout-order.use-case.ts`, `…/infrastructure/drizzle-order.repository.ts` |
| **Exactly-once settlement** | One workflow per order, the only writer of its status. Each move is a pure transition that lands through `applyOrderChange`: the order row lock plus a from-status guard, so a retried activity is a no-op. No distributed lock. Capture is the pivot: it runs once, idempotently, after stock has committed, and everything before it is undone by release and void | `apps/order-service/src/modules/order/domain/checkout-saga.ts`, `…/infrastructure/drizzle-order.repository.ts` |
| **Duplicate checkout requests** | Two layers: a per-`(scope, key)` idempotency entry gate that replays the first response body and status, and a `UNIQUE (user_id, idempotency_key)` index on `orders` as the backstop. A key reused with a different request body is `422`, not a silent replay. A key left `IN_PROGRESS` by a crashed request is reclaimable after a 30 s lease; a reclaim racing a request that is still alive is safe, because checkout also takes a per-user advisory lock and the unique index still decides | `apps/order-service/src/modules/order/interface/idempotency.interceptor.ts`, `…/application/ports/idempotency-store.port.ts` |
| **Refresh-token theft** | Rotation runs in one `FOR UPDATE` transaction. Presenting a token that was already replaced or revoked revokes the **entire family**, not just that token — and revocation is checked before expiry, so a retired token still reads as reuse rather than as an expiry. Only a replay that finds live tokens counts as theft and bumps the session epoch, so an old token replayed again cannot keep logging the owner out. A replay within `REFRESH_REUSE_GRACE` (default 20 s) of the token's rotation, as two tabs or a client retry send, answers `401` and revokes nothing: it gets no tokens, and only the successor stays valid. Rotation, the login insert, logout, logout-all, session revoke and password change or reset all take one exclusive per-user advisory lock, so a revoke never misses a successor inserted by a rotation already in flight, and a login or password change that checked a password a concurrent reset replaced stores nothing | `apps/user-service/src/modules/user/infrastructure/drizzle-refresh-token.repository.ts` |

## Distributed systems

Checkout is a saga orchestrated by the order-service as a Temporal workflow (`CheckoutSaga`, id `checkout-<orderId>`), with stock and payment as its two TCC participants. Capture under Stripe manual capture is the pivot: before it, everything is undone by a release and a void; after it, the order is `PAID`, and only an admin's refund undoes it, through a `RefundOrder` workflow of its own that returns the money first and the stock after, so a refund Stripe fails leaves nothing to undo ([decision record](./system-architecture.md#admin-refunds-a-separate-refundorder-workflow-money-before-stock)). The decision, its rejected alternatives and when to revisit it are in [system-architecture.md](./system-architecture.md#checkout-saga-orchestration-on-temporal-tcc-on-stock-and-payment); the order's states are drawn in the [order-service README](../apps/order-service/README.md#order-lifecycle).

```mermaid
sequenceDiagram
  autonumber
  actor B as Buyer
  participant O as order-service
  participant W as CheckoutSaga (Temporal)
  participant I as inventory-service
  participant P as payment-service
  participant S as Stripe
  B->>O: POST /orders (Idempotency-Key)
  O->>O: order RESERVING + key, one transaction
  O->>W: Update-with-Start, wait up to CHECKOUT_RESERVE_WAIT_MS
  W->>I: Try (reservation_orders fence, CHECKOUT_TRY_TIMEOUT_MS)
  I-->>W: HELD, or refused
  W->>O: RESERVING to PENDING with order.placed, else REJECTED
  O-->>B: 201 (409 or 503 with Retry-After)
  B->>O: POST /orders/:id/pay
  O->>P: open a manual-capture session
  P->>S: create the Checkout Session
  B->>S: authorize the card
  S->>P: webhook (or the reconcile sweep)
  P-->>O: payment.authorized on order-events
  O->>W: signal
  W->>P: verify the authorization
  W->>O: PENDING to CONFIRMING
  W->>I: commit the hold
  W->>P: capture, the pivot
  W->>O: CONFIRMING to PAID with order.paid
  Note over W,P: at the deadline, or on cancel, the saga instead releases the stock and closes the session or voids the hold
```

### Checkout anomalies

| Anomaly | Countermeasure | Where |
| --- | --- | --- |
| **A Try times out on the wire, then lands** | The Try is one attempt, aborted with its activity. The release that compensates it writes the `reservation_orders` fence first, so the late Try is refused (`FENCED`, answered `CONFLICT`) instead of holding stock nobody will release | `apps/inventory-service/src/modules/inventory/application/inventory-participant.service.ts` |
| **A command is delivered twice, or a worker dies mid-activity** | Commit, release, restock, capture and cancel are idempotent per order, and their activities retry until they land. Temporal replays the workflow after a crash and the order write is guarded by its from-status under the row lock | `apps/order-service/src/modules/order/infrastructure/temporal/workflows/checkout-saga.workflow.ts` |
| **A cancel races the card authorization** | Both are saga inputs handled in order by one workflow, so the order ends one way. A cancel is refused with `409` once payment is being taken | `apps/order-service/test/integration/checkout-saga-cancel.e2e-spec.ts` |
| **The webhook never arrives, or arrives five times** | A polling reconcile sweep asks Stripe about payments whose event never came; `webhook_events` deduplicates on `(provider, event_id)` | `apps/payment-service/src/modules/payment/application/use-cases/reconcile-tcc-payments.use-case.ts` |
| **The card is authorized after the order closed** | A `lateAuthorization` run voids it; an order the database does not hold counts as not `PAID`, so such a run never captures | `apps/order-service/src/modules/order/application/use-cases/forward-payment-authorization.use-case.ts` |
| **Stripe fails or loses a capture answer** | The idempotency key is `capture:{paymentId}:{gen}`, and `gen` moves only after a 5xx that Stripe did not apply, because Stripe replays a stored 5xx for its key | `apps/payment-service/src/modules/payment/infrastructure/schema/payment.schema.ts` |
| **Cleared money on a session no checkout owns** (a card authorized late is voided, never charged, so this is the one way a dead order still holds money) | Logged and counted as a refund owed (`payment_refund_owed_total{source="webhook_direct"}`); no alert fires on it, and a person returns it ([RUNBOOK → A refund is owed](../RUNBOOK.md#a-refund-is-owed)) | `apps/payment-service/src/modules/payment` |
| **Stripe fails a refund, and the money is owed** | What is owed is worked out from Stripe's own refunds and disputes, never from a webhook body, so events in any order end on the same amount. `PaymentRefundFailed` fires for as long as something is owed, except while a bank dispute is being decided, and recording a payment by hand is refused while that dispute could return the same money | `apps/payment-service/src/modules/payment/domain/charge-standing.ts` |
| **Temporal is down** | `POST /orders` and cancel answer `503` with `Retry-After` and hold no stock; sagas already running converge when it returns. A `RESERVING` order whose start never reached Temporal is handed back by the reaper | `apps/order-service/src/modules/order/application/use-cases/reap-reserving-orders.use-case.ts` |
| **A settled order disagrees with a participant** | An invariant checker compares each settled order with its stock and payment, every minute while a run is short, and reports by kind; the system test asserts the same invariants after each injected fault | `apps/order-service/src/modules/order/application/use-cases/run-checkout-invariants.use-case.ts` |

### Messaging and event delivery

| Problem | Approach | Where |
| --- | --- | --- |
| **The dual-write problem** | Events are rows written by the same transaction as the change they describe. A relay polls `published_at IS NULL` with `FOR UPDATE SKIP LOCKED`, publishes to BullMQ and marks the row published in one transaction — at-least-once, safe on every replica, no leader election. The service that writes the row owns the relay: the api's, the payment-service's and the order-service's each read their own outbox, and the queue each event goes to comes from the service's route table. A published row is never sent again, so Redis must have the job on disk when it answers: a service with an outbox refuses to boot on a Redis whose `appendfsync` is not `always` | `packages/messaging/src/outbox/outbox-relay.ts`, `apps/api/src/shared/messaging/event-routes.ts`, `apps/order-service/src/shared/messaging/order-events.routes.ts` |
| **At-least-once → exactly-once** | The consumer claims `message_id = outbox.id` in an `inbox` table (`UNIQUE (consumer, message_id)`) and applies the handler's effect **in that same transaction** (anything slow, such as a call to another service, is prepared before it opens). A redelivery loses the claim and does nothing; a handler that throws takes its claim down with it, so the redelivery does the work | `packages/messaging/src/queue/domain-event.processor.ts` |
| **Sweeping the inbox safely** | Inbox claims are swept on a schedule (`RETENTION_INBOX_DAYS`, default 30d), and the app **refuses to boot** if that retention is shorter than the queue's failed-job horizon — deleting a claim while its message can still be redelivered would apply the effect twice | `packages/messaging/src/inbox/sweep-inbox.ts` |
| **Poison messages** | BullMQ retries with backoff to a bounded attempt budget (`QUEUE_CONSUMER_ATTEMPTS`, default 8 including the first delivery; `order.paid`, which waits on the user-service, gets 15 with a capped backoff, as does `payment.authorized`, which signals the checkout saga and so must outlive a Temporal outage, and `catalog.*`, which waits on the search engine), then routes to the dead-letter queue of the queue it rode: `order-events-dlq` or `api-events-dlq`. Each queue has one consumer service: the order-service for `order-events`, the api for `api-events`, so a burst of catalog events never waits behind order and payment work. `pnpm queue:replay-dlq:order --queue order-events` and `pnpm queue:replay-dlq --queue api-events` interrogate the inbox before re-publishing: a job whose effect already landed is reported `skipped`, and `--force` cannot override that — it only admits a job old enough that its claim may have been swept. Dry run is the default, and `--limit` counts the jobs replayed (or previewed), reading past the ones it skips | `packages/messaging/src/queue/dead-letter.replay.ts`, `packages/internal-contracts/src/queues/order-events.ts`, `apps/order-service/src/shared/messaging/order-events.routes.ts` |
| **Search index consistency** | No transaction reaches the engine, so the index follows Postgres through the outbox. Every catalog write bumps `products.search_version` and appends its event in the same transaction; the worker re-reads the product and writes it with `version_type: external`, so the engine refuses a stale, repeated or reordered delivery. An archived product stays as a versioned tombstone, so a late write cannot bring it back. A rebuild fills a fresh index behind a second alias and swaps atomically ([decision record](./system-architecture.md#search-index-consistency)) | `apps/api/src/modules/product/application/catalog/services/product-search-sync.service.ts`, `…/infrastructure/catalog/search/elasticsearch-catalog-search.adapter.ts` |
| **Payment saga convergence** | In the payment-service, two paths record a card hold: the HMAC-verified webhook and the reconcile sweep. Either writes `payment.authorized` once per order to the payment-service's own outbox, whose relay puts it on `order-events`; the order-service's consumer signals the order's workflow, which verifies the authorization with the payment-service before it commits stock. The workflow's own deadline timer expires an order nothing paid, releasing the stock and closing the session, so no sweep over orders is needed | `apps/payment-service/src/messaging/event-routes.ts`, `apps/order-service/src/modules/order/domain/checkout-saga.ts` |
| **A TCC participant across the network** | The saga's Try is one HTTP attempt inside its budget (`CHECKOUT_TRY_TIMEOUT_MS`), aborted with the activity: a lost answer is a `503`, and the release that compensates it fences the late hold. A breaker counts only the service's own faults, never a `409`, a `4xx` or a `503` coded `LOCK_BUDGET_EXHAUSTED`, so neither a sold-out SKU nor a contended one can open it. The payment-service has the same shape: `/pay` makes one attempt and answers `502` when the service fails, and its breaker counts only a `5xx` or no answer. Each internal callee admits each caller by a token of its own, and an allowlist per route says which caller may call it | `apps/order-service/src/modules/order/infrastructure/order-inventory-participant.http-adapter.ts`, `…/order-payment-participant.http-adapter.ts`, `packages/platform/src/internal-api/caller-token.guard.ts` |
| **Trace continuity across the async hop** | The outbox writer captures the W3C `traceparent` at insert, the relay carries it onto the job, and the consumer resumes it, so one trace runs from HTTP request through outbox insert, relay publish and consumer handler. Temporal's OpenTelemetry interceptors carry it across the saga: the client call sends it in a workflow header, the sandbox spans the run, the update and the signal handlers and every activity it schedules, and the activity's own call to the inventory- or payment-service continues it. `POST /orders` and the Try it runs are one trace; a consumed `payment.authorized` and the verify, commit and capture it sets off are another, the event's. Workflow spans leave the sandbox through a sink into the preload's span processor | `apps/order-service/src/modules/order/infrastructure/temporal/workflow-tracing.ts`, `packages/messaging/src/outbox/drizzle-outbox.writer.ts`, `packages/messaging/src/queue/domain-event.processor.ts`, `apps/order-service/test/integration/checkout-saga-trace.e2e-spec.ts` |

### Background jobs on several replicas

Every scheduled job runs in every replica: there is no leader election, so each job has to be safe against a twin running the same tick against the same database. With the services at two replicas each, every job was read for what it claims and what it does outside its database.

| Job | How two replicas stay out of each other's way | Effect of a second run |
| --- | --- | --- |
| Outbox relay (every service) | Claims unpublished rows `FOR UPDATE SKIP LOCKED`, publishes and marks them in one transaction | None: the other relay skips the locked rows, and a crash between publish and commit re-adds under the same job id |
| Retention sweeps (inbox, published outbox, idempotency keys, rejected orders, webhook events, auth tokens) | `DELETE … WHERE id IN (SELECT … LIMIT n)` on rows no live path reads | None: the second delete waits on the row lock, then finds the rows gone |
| Media sweep (api) | Claims assets with one conditional `UPDATE … SET status = 'SWEEPING'` whose predicate is re-checked after a lock wait, then deletes only rows still `SWEEPING` | None, unless a claim outlives the sweep timeout: then a second storage delete of an absent key |
| Lapsed-hold sweep (inventory-service) | Locks each lapsed header `FOR UPDATE SKIP LOCKED` and re-checks it is still `HELD`; takes batch after batch for at most half its interval | None: the other replica finds no row and counts the release as raced |
| Reserving-order reaper (order-service) | Starts the order's saga under its deterministic workflow id, which Temporal refuses to start twice | One refused start |
| Payment reconcile (payment-service) | One sweep at a time across replicas: a session advisory lock (`pg_try_advisory_lock`) held on its own connection for the tick, since the sweep calls Stripe for every stale row and must not hold a transaction across those calls | None. Before the lock both replicas asked Stripe about every stale row, and voided a hold under a cancelled order twice under one idempotency key; the state and the event were already written once |
| Checkout invariant checker (order-service) | Read-only | The same checks twice, and a gauge per replica, which `CheckoutInvariantViolation` already reads as the maximum |
| Session epoch reconcile (user-service) | Publishes epochs with a Redis max-set | The same writes twice, which leave the same value |
| Search index provisioning at boot (api) | Create-if-absent, losing a create race treated as success | None |

The two-replica case is pinned where a second run would act: the payment reconcile test holds the lock from another session and expects the sweep to stand aside, then runs two sweeps at once and expects one Stripe read per stale payment. Run with `SYSTEM_REPLICAS=2`, the checkout system test runs every scenario against two replicas of each service and kills one order-service and one inventory-service replica mid-saga, with the cross-database invariants checked after.

## Performance and caching

| Problem | Approach | Where |
| --- | --- | --- |
| **Thundering herd on cache expiry** | Reads go through stale-while-revalidate behind a Redis **single-flight rebuild lock** with a lease and jitter: one request rebuilds, everyone else is served the stale value. `cache_rebuild_duration_seconds` measures the rebuild | `apps/api/src/shared/cache/swr-cache.service.ts`, `apps/api/src/shared/cache/single-flight.lock.ts` |
| **Thundering herd without Redis** | When Redis cannot answer (the generation, the read, the lock) or a waiter outlasts its lock budget, concurrent lookups of one key in a process share one Postgres read, so an outage multiplies source reads by the replica count, not by the traffic | `apps/api/src/shared/cache/swr-cache.service.ts` (`readThroughShared`) |
| **Overload into one event loop** | The api admits at most `HTTP_MAX_IN_FLIGHT` (48) requests at once and answers the rest `503` with `Retry-After` before any Nest middleware runs; `/health*` and `/metrics` are never refused. Past a few dozen in flight a Node process only queues, until Redis and pool timeouts turn an overload into errors for everyone. A request keeps its place until its response is closed **and** its handler is done: freed on the hang-up alone, impatient clients would each leave a handler running and let the next one in. Refusals count in `http_requests_shed_total`, not in `http_requests_total`, so the burn-rate alerts miss them and `SustainedLoadShedding` pages instead | `packages/platform/src/resilience/in-flight-slots.ts`, `load-shedding.middleware.ts` |
| **Connection storms at the gateway** | Each upstream address gets at most `UPSTREAM_MAX_CONNS` (64) connections, 64 kept idle. Unbounded, every request past the idle pool dialled a new connection: in each local overload run the gateway ran out of ephemeral ports or hit its memory limit, while capped runs at the same load answered without a `502`. The api, the inventory-service and the order-service are resolved by the gateway itself, so the cap applies per replica and grows with the replica count | `apps/gateway/Caddyfile` |
| **Replicas behind one name** | The gateway resolves the api, the inventory-service and the order-service on a 5s timer and round-robins over every address. A dial to a replica that went away fails within a second and the request goes to another replica, while the gateway takes the dead one out for two seconds; a `503` takes no replica out, since it is a replica shedding load or a dependency down, and benching it would pile its share onto the others. A request that reached a replica is retried only if it is a `GET`, or carries an `Idempotency-Key` and no body, which Go's transport replays when the connection drops before an answer: a checkout cut off by a dying replica reaches the other one, which finds its key still claimed and answers `409` until the 30s claim lease lets a retry find the same order | `apps/gateway/Caddyfile`, `apps/gateway/test/replicated-upstreams.system-spec.ts`, `apps/order-service/test/system/checkout-fault.system-spec.ts` |
| **Catalog-wide invalidation** | A generation, not key enumeration: replacing one Redis value retires every catalog key at once, in O(1). A generation is never reused, so a Redis that loses or evicts it cannot bring an invalidated entry back under a new write. Staleness after a *missed* invalidation is bounded by `CATALOG_CACHE_TTL_SEC` **plus** the shared stale window and jitter (≈100s at defaults) | `apps/api/src/shared/cache/generation-tracker.ts`, `apps/api/src/modules/product/infrastructure/catalog/caching-catalog-admin.repository.ts` |
| **Redis on every hot read** | With `CACHE_L1_ENABLED` (on by default) each process answers hot catalog reads from its own memory and asks Redis only for the generation, once a second. That second is also how stale another replica can be after an admin write ([why](./system-architecture.md#two-cache-tiers-tied-together-by-a-generation-remembered-for-a-second)) | `apps/api/src/shared/cache/local-cache.store.ts`, `apps/api/test/integration/catalog-local-cache.e2e-spec.ts` |
| **Stock on a page many people watch** | The levels of a product's SKUs are read once a second at most, whatever the traffic, through the same cache and rebuild lock with no stale window, so a page nobody opened for a while does not show the level of its last visit. At 800 reads a second of 100 products, about 85 a second reached the inventory database; after the last unit was held, two api replicas went on showing stock for about a second at p99. An unreachable inventory-service reads as `UNKNOWN`, which is never cached ([why](./system-architecture.md#stock-on-the-storefront-pulled-through-a-one-second-cache-never-exact)) | `apps/api/src/modules/product/infrastructure/catalog/caching-stock-availability.adapter.ts` |
| **Cache poisoning across deploys** | The cache codec re-validates every field on read, so a shape change between deploys degrades to a cache refill instead of a 500 | `apps/api/src/modules/product/infrastructure/catalog/product-cache.codec.ts` |
| **Presigned URLs vs cached documents** | Catalog stores **asset ids, never URLs**. A presigned URL outlives its cache entry by minutes and the entry by hours, so URLs are resolved *after* the cache read — one batched call per response page. An id whose asset has since gone is dropped rather than rendered as a broken image | `apps/api/src/modules/product/application/catalog/use-cases/get-product-detail.use-case.ts` |
| **Unbounded cache keys** | Redis is shared and set to `noeviction`, so an anonymous reader must not decide how much it holds. The product list is cached only for its first five pages, never with a search text, and never when it is empty, which is what a made-up `categorySlug` gives. The rest reads Postgres, once per key per process at a time, with every parameter bounded at the DTO edge | `apps/api/src/modules/product/infrastructure/catalog/caching-product.repository.ts`, `apps/api/src/modules/product/interface/catalog/dto/list-products-query.dto.ts` |
| **Deep pagination cost** | Count and page are read inside one repeatable-read read-only snapshot with a tie-broken sort, so the total and the rows cannot disagree | `apps/api/src/modules/product/infrastructure/catalog/drizzle-product.repository.ts` |
| **Deep order history** | The order lists take an opaque cursor of `(created_at, id)` and walk a composite index in that order, so page 500 reads the same 24–26 buffers as page 1, at ten million orders and with a status filter ([measured](#order-lists-at-one-and-ten-million-orders)). `created_at` travels as the microsecond text Postgres renders, since a JS `Date` would cut it to milliseconds and skip or repeat the orders sharing one. Cursor pages run no count; page mode keeps its count and `OFFSET` | `apps/order-service/src/modules/order/infrastructure/drizzle-order.repository.ts`, `apps/order-service/src/modules/order/interface/order-list-cursor.ts` |

## Measured performance

The first three sets of numbers below are from k6 against the **live Railway deployment**, not a local run and not a projection; the [local controlled rig](#local-controlled-rig) after them is where a bottleneck can be attributed. The live runs date from September 2026, before any service was split out of the monolith, and the deployment is paused now. They use an anonymous read profile (health, catalog list, product detail) from one client. Those scripts are gone; the suite that replaced them targets the local rig only and is not in the repository.

**Read this before reading the numbers.** They are client-side timings taken from a single machine in Vietnam against a deployment in another region, so **the round trip dominates every figure**. The measured TCP connect time is **≈90 ms**, and `GET /health/live` — which touches no database, no cache, and no authentication — still costs **≈305 ms**. That ~305 ms is the floor of the path, not the cost of the application. What the application costs is the *gap above that floor*, and the whole point of the table is that there barely is one.

### Steady read profile — 1.5 req/s, 4 min, 361 requests

Offered under the app-wide IP throttle so the app is measured rather than the rate limiter. **0 × `429`, 0 × `5xx`, 0 dropped iterations.**

| Route | Work it does | min | med | p90 | p95 |
| --- | --- | ---: | ---: | ---: | ---: |
| `GET /health/live` | none — the path floor | 290.5 ms | 310.5 ms | 619.3 ms | 700.2 ms |
| `GET /products` | cached list, page 1 | 296.1 ms | 311.9 ms | 422.5 ms | 622.5 ms |
| `GET /products/:slug` | cached detail | 297.1 ms | 310.4 ms | 449.9 ms | 639.2 ms |

**A cached catalog read is within ~1.5 ms of a no-op liveness probe at the median**, and within ~7 ms at the minimum. The SWR cache and the generation-based invalidation are doing what [Performance and caching](#performance-and-caching) claims: at steady state the product itself comes from Redis, and the residual cost is too small to separate from network jitter. A read of a product with images still asks Postgres for their storage keys, unless `CACHE_L1_ENABLED` keeps them in memory.

### Load — 50 req/s, 30 s, 1,500 requests

**0 × `429`, 0 × `5xx`, 0 dropped iterations.** A **32×** increase in offered load left every median unchanged within ~5 ms — all three, in fact, came in marginally *faster* than at 1.5 req/s, which is the signature of a system nowhere near its knee:

| Route | min | med | p90 | p95 |
| --- | ---: | ---: | ---: | ---: |
| `GET /health/live` | 291.2 ms | 305.9 ms | 618.0 ms | 725.2 ms |
| `GET /products` | 291.1 ms | 308.4 ms | 588.7 ms | 737.6 ms |
| `GET /products/:slug` | 292.4 ms | 307.7 ms | 584.2 ms | 646.3 ms |

### Saturation — 150 req/s offered, 30 s

k6 got through **≈81 req/s**, 54 % of what it offered; the rest never completed inside the run, and the raw output that would say why was not kept. Of the requests it did complete, **28 % answered `429`** and one returned `5xx`. Latency on the requests that *were* served stayed flat (median 306 ms, p95 640 ms). The `429`s are the per-IP rate limiter holding one client to its quota, not load shedding, so this run says nothing about how the application behaves when overloaded; [Runtime sizing](#runtime-sizing) does.

Those `429`s are also where the `TRUST_PROXY` gap that [the gateway later closed](./system-architecture.md#caddy-gateway-as-the-public-entry-and-trust_proxy) showed itself: k6 reuses connections, so many requests shared one proxy peer address and *did* trip the 100/60 s tier — while a client opening a fresh connection per request never did. Same offered load, opposite outcome, decided by connection reuse rather than by who is calling.

**The ceiling here is not attributed.** It could be the single Railway container, the platform edge, the client, or the WAN path, and a single-client run from one continent away cannot tell them apart. Calling ~81 req/s "the application's capacity" would be dishonest. The experiments that *can* attribute a bottleneck run against the local stack, where Prometheus is scrapable and the `route:http_request_duration_seconds:p99` recording rules are authoritative — see [Local controlled rig](#local-controlled-rig).

> At the time of this run `/metrics` answered `404` on the deployment (no `METRICS_TOKEN` was configured), so no server-side latency, cache-hit or pool figures were available to corroborate these client-side numbers. Prometheus on Railway now scrapes it with the api's token.

### Runtime sizing

How many replicas, connections and threads to give a service, from a campaign on a local rig whose scripts and reports are not in the repository: Apple M4, every container capped, 20,000 products with 1 to 3 images each. The arms behind this table ran at least twice. The CPU costs hold for this machine; the shapes should carry over.

| Setting | Rule | Measured |
| --- | --- | --- |
| api replicas | With signed image URLs, `ceil(peak req/s ÷ 200)`, 1 CPU each: 200 is the rate one replica holds at 70% CPU, and at 85% it starts to shed. With public URLs and the local cache one replica holds 1,400 cached reads at 64% | 1 × 1 CPU serves 288–333 req/s flat out, 1 × 2 CPUs 419–433, 2 × 1 CPU 594–612, 4 × 0.5 CPU 478–557 |
| `HTTP_MAX_IN_FLIGHT` of the api | High enough for bursts at the target rate, and well below the gateway's `UPSTREAM_MAX_CONNS`: a request without a connection waits at the gateway, where the api cannot refuse it. Past the CPU ceiling it only lengthens the queue | At 300 req/s, 48 slots refuse 0.5–3.4%, 96 refuse 0–0.4%. At 600, a refusal takes 3.9–5.0 s at the median with 48 slots and 64 connections, 70–80 ms with 96 and 256. That was with signed image URLs and 0.4 CPU for the gateway: with public URLs and 1 CPU, 48 and 64 refuse in 30 ms at 2,400 req/s, so they stayed the defaults |
| `ARGON2_MAX_CONCURRENT` of the user-service | No more than the container's CPUs, and 1 below a whole CPU. Leave `UV_THREADPOOL_SIZE` at 4, so DNS lookups and token signing keep threads of their own | Before the limit, with one hash per libuv thread. On 2 CPUs: 2 at once 111 logins/s, 4 at once 89, 8 at once 73. On 0.4 CPU: 1 at once 22, 2 at once 16, 4 at once 12. Hashing alone, with and without the limit: [user-service README](../apps/user-service/README.md#password-hashing-under-load) |
| `DB_POOL_MAX` of the order-service | At least its workers' connections plus 5 for HTTP (30, checked at boot), and `replicas × pool × 2 < max_connections`, because a deploy overlaps old and new replicas | 14, 20 and 40 perform the same at 3 orders/s with no client waiting, measured with 2 activity slots of each kind. At the default 32, 1 replica needs 64 of 100 connections; 2 replicas need 128, so raise `max_connections` first |
| `SAGA_ACTIVITY_CONCURRENCY` | Above paid orders/s × 3 activities × seconds per activity, or paid orders queue for a slot | Measured when a paid order still took 5 activities. At 10 orders/s offered, one run each: with 2 slots an authorized order waits 69 s for slots and turns `PAID` after 71 s (medians); with 10, 0.5 s and 12.5 s. 53% of buyers gave up in both, so slots shorten the wait and do not raise the rate that holds |
| `TEMPORAL_MAX_CACHED_WORKFLOWS` | 400 in a 1 GB container: the open orders expected at the highest rate, and no more than the memory holds | At 15 orders/s, two runs each, with more CPU for Temporal and its database: with the SDK's 210, up to 16.8% of buyers gave up; with 400 and with 600, none did. Peak resident memory at up to 20 orders/s is 684 MB with 400, 699 with 600 and 985 with 1,000 |
| Memory limit of the order-service | 1 GB or more. Node sizes its heap from the container's limit and, unless told otherwise, the Temporal SDK sizes its workflow cache from the heap; an order pushed out of the cache is replayed from its first event at its next step | 512 MB caches 34 workflows, 1 GB 210, 2 GB 539. At 10 orders/s offered with 10 slots, two runs each: with 34 cached the workflow thread takes 153–173 millicores and the service 86–95% of its 0.75 CPU; with about 550, 57–68 and 54–64%, at a peak of 722 MB resident. Neither cache size held that rate |
| `CHECKOUT_ADMIT_PER_SEC` | About 80% of the highest rate that holds: 8 for an order-service of 0.75 CPU beside a Temporal of 0.4 | Without it, every order paid: 10/s held in 6 runs of 7, 12/s in 1 of 2, 14/s in 0 of 1. With it, 5/s held in 8 of 8, and 10/s offered became 8.4/s placed and paid ([What limits checkout](#what-limits-checkout)) |

**Node is one thread of JavaScript, not one CPU.** A second CPU on the same process adds 30 to 47%, plausibly by moving garbage collection and network work off the main thread's core. A second process adds 79 to 112%.

**Reads are bound by signing.** On every read, cache hit or not, the api looks up the images' storage keys and signs one URL per image with the AWS SDK. At the same rate, a read costs 3.5 ms of CPU signed and 1.2 ms unsigned at 200 req/s, and 3.3 against 0.9 ms at 300: signing takes two thirds to three quarters. With `STORAGE_PUBLIC_BASE_URL` set there is nothing to sign, and the same replica serves 600 req/s at about 40% CPU; past 800 its 48 in-flight slots give out before the CPU does. The Redis client is 2% of the profile and JSON little more, so a cache in the process saves little while every read still signs.

**The local cache pays once signing is gone.** `CACHE_L1_ENABLED`, off and on in the same image, two runs each, one replica on one CPU:

| Image URLs | CPU per read | Highest rate under 0.1% errors in both runs | Redis commands per 1,000 requests at that rate |
| --- | --- | --- | --- |
| Unsigned | 30–43% less up to 1,000 req/s | 700 req/s off, 1,400 on, the most that was tried | 2,010 off, 6 on |
| Signed | 1–13% less | 250 req/s off, 300 on | 2,030 off, 37 on |

Off, unsigned reads run out of in-flight slots before CPU; a read answered from memory holds its slot for about a millisecond. The one step that missed the 250 ms p99 target with the cache on, 393 ms at 1,200 req/s, did not repeat and passed at 1,400. Two later runs held 1,400 again, at a p99 of 34 ms with 3 reads in 360,000 refused; at 2,400 offered, 0.17% were refused, within 39 ms at p99. Memory did not move with 400 hot entries, and with the cache filled to its default limit the api used 131 of 512 MiB, on seeded products with short descriptions.

### What limits checkout

**Symptom.** Every order paid, the rig held 5 orders a second and fell behind at 10. Orders were still placed, but turned `PAID` 18 to 21 s after the payment (p95), and at 15 to 20 a second a third or more of the buyers gave up.

**The first explanation was wrong.** An earlier campaign blamed a vacuum of Temporal's visibility table for starting it and buyers' retries for keeping it down. Seven hypotheses were written down before the next one, each with the result that would disprove it, and four fell: the vacuum, the retries, status polling and the per-step visibility writes ([Tried and did not help](#tried-and-did-not-help)). The service did not stay down either: after an overload, `/orders` answered again within 5 to 30 s in most runs.

**Lifting one CPU cap at a time found the real order.** Three minutes at each rate, every order paid:

| Limit | Shows at | Evidence |
| --- | --- | --- |
| CPU of the Temporal server, 0.4 | 10 orders/s | With 1 CPU for it, 2 runs of 2 hold. With more only for its database, or only for the order-service, none does |
| CPU of the order-service, 0.75 | 14 to 15/s | 93 to 99% of its cap while everything else has room |
| Waiting for the disk in Temporal's database | 20/s, no CPU cap anywhere | It syncs its WAL 83 to 91% of the time. With `synchronous_commit` off 2 of 2 hold, which is how the cause was proven and not something to ship: after a power cut Temporal could forget a step it had confirmed for an order whose money is moving |

**Falling behind makes it worse.** The Temporal SDK keeps as many workflows in memory as the heap suggests, 210 here. With more orders open than that, each step may replay its order's history from the start, and an order costs the order-service 74 to 106 ms of CPU instead of 46 to 50. Capacity drops just when it is needed.

**What changed.**

- **Fewer steps after the payment.** Confirming the order and committing its stock are one activity, and writing `PAID` is a local one: 3 activities an order instead of 5, and 40 history events instead of 49. Runs already open replay the old path behind a `patched` marker. It saves 8% of an order's CPU at 3 a second, short of the 15% asked of a change that only saves CPU. It stayed for what it does at 10: 20% less CPU, `PAID` after 2.2 s instead of 17.7 (p95), and 3 runs of 3 held where none of 3 did.
- **400 workflows cached instead of 210**, which fits the container's memory.
- **A limit on new checkouts.** `CHECKOUT_ADMIT_PER_SEC` counts them in Redis over all replicas and refuses the rest with `503` and `Retry-After` before a saga starts. Set to 80% of the rate that holds.
- **Refusals that stay quick while the database is busy.** With 430,000 orders in the table, a vacuum of it takes all the CPU `order-postgres` may use for 13 to 19 s. With the limit checked after the `Idempotency-Key` was claimed, a refusal cost two commits there, and the slowest hundredth took 868 to 1,492 ms with a vacuum forced into the run. Checking it before the claim was not enough (713 and 975 ms): 15 to 18% of the refused had seen a free turn and lost it to another buyer only when their order was written. Now whoever sees a turn gets it, the limit runs into debt, and those who come next wait it out: 201 and 283 ms under the same vacuum.
- **A cheaper invariant check.** Once a minute it read every order settled in the last 24 hours with a filter its index could not serve. Reading along the index took an order from 297 to 210 ms of CPU, with a day's orders in the table. At 370,000 orders a day a run still outlasted its minute, so it never paused: at 5 orders a second an order cost 212 ms with the checker and 156 without. It now rests after each page, three times as long as the page took.

**Where it stands.** Same CPU caps, every order paid, the invariant checker running, every run audited and none with a broken rule:

| Load | Runs | Gave up | Payment to `PAID`, p95 | Refusals, p99 |
| --- | --- | --- | --- | --- |
| 5/s for 4 minutes | 8, all held | 0% | 1.9 to 2.2 s | none |
| 10/s for 3 minutes | 2 | 15.5 and 15.6% | 2.1 and 2.2 s | 21 and 37 ms |
| 10/s for 2 minutes, then 2/s | 3, errors gone 10 s after the drop | 9.5 to 10% | 2.0 to 2.1 s | 26 to 33 ms |
| 20/s for 2 minutes, then 2/s | 1, errors gone after 20 s | 45% | 2.2 s | 84 ms |
| The same without the limit | 1, errors gone after 5 s | 29% | 23.8 s | 6.2 s |

An order at 5 a second costs 156 to 169 ms of CPU over all containers. Past 8 orders a second the rest are turned away on purpose: a buyer here tries twice more after `Retry-After`, then gives up. The last two rows show what that costs and buys. In one run each, the limit served fewer buyers, 1,575 paid orders against 1,838; without it 715 of the 2,553 orders placed ended rejected or cancelled, and a payment took 23.8 s instead of 2.2 to show as `PAID`. If the crowd is gone within a minute, [a queue](#a-short-burst-refuse-it-or-queue-it) keeps most of the buyers the limit turns away.

**The next step would be a second order-service,** once Temporal has the CPU for it. At 15 orders a second with more CPU for Temporal and its database, two replicas placed 14.9 a second and nobody gave up, where one placed 9.9 and lost 26 to 35% of the buyers. Each replica opens its own 32 connections, twice that during a deploy, so `max_connections` of `order-postgres` has to go above 128 first.

### A short burst: refuse it or queue it

1,000 buyers arrive within 10 seconds, each tries twice more after a `503`, and everyone who gets an order pays for it. Same hardware and CPU caps as above, three ways to answer, each run audited and none with a broken rule:

| | Runs | Orders placed | Paid | Gave up | Payment to `PAID`, p95 |
| --- | --- | --- | --- | --- | --- |
| No limit | 2 | 293 and 321 | 177 and 187 | 71 and 68% | 9.8 and 11.0 s |
| `CHECKOUT_ADMIT_PER_SEC` at 8 | 2 | 241 and 252 | 241 and 240 | 76 and 75% | 4.7 and 5.2 s |
| The limit and the queue | 3 | 701 to 709 | all of them | 29 to 34% | 2.2 s |

**Without a limit four in ten orders are never paid.** The checkouts waiting for their saga hold every in-flight slot of the order-service, so a buyer who has an order gets `503` when trying to pay for it. The limit wastes almost nothing but serves no more people, since the buyers it refuses are gone before the next minute's capacity comes.

**The queue serves about three times as many, later.** It holds what 8 orders a second place in a minute; the buyers it has no room for get `503` at once (p99 162 to 175 ms). The wait is 35 to 36 s at the median and 62 s at most. No accepted checkout expired or was left open, and one account sending 20 checkouts a second got the three places a buyer may have. Orders were placed at no more than 504 in any 60 seconds, which is 8 a second plus the limit's own burst of 24. That also held in 2 runs that mixed queued and plain checkouts, so the two paths do share one budget. The price was paid by the plain ones: they are refused while anyone is queued, and about 95% of those buyers gave up.

**The `202` misses its target of 300 ms at p99, for want of CPU.** It takes 83 to 109 ms at the median, 240 to 283 at p95 and 389 to 552 at p99, with the order-service at 94 to 97% of its 0.75 CPU, which the sagas need as well. With twice the CPU for the service and its database, 2 runs gave 110 and 136 ms at p99. A profile of the burst shows nothing large left to remove: 24% is writing to sockets, 11% building SQL. What did help was accepting fewer at once. With 20 slots a `202` took 662 ms at p99, with 8 it took 394 and with 5 it took 373, one run each, and all three accepted 707 to 709 buyers.

**A sale of 200 units,** one switch more in each row. 1,000 buyers arrive within 10 s while 5,000 people browse, and a second earlier 200 accounts behind one address try to take three units each. Two runs a row, sold exactly 200 in all of them:

| | Sagas started | Units that went to ordinary buyers | Told "sold out" rather than "try later" | Product pages, p99 |
| --- | --- | --- | --- | --- |
| Baseline | 469 and 456 | 107 and 89 | 69 and 16 | 249 and 248 ms |
| With the local cache | 478 and 445 | 105 and 92 | 83 and 4 | 32 ms and 2.8 s |
| With the stock gate | 200 and 201 | 124 and 90 | 242 and 26 | 52 and 184 ms |
| With the limit and the queue | 202 and 200 | 139 and 138 | 852 and 857 | 33 and 58 ms |

The gate ends the sagas that were bound to fail. The queue, with its limit of 24 open checkouts per network, is what keeps the group from taking half the sale, and it gives almost everyone a real answer. The order-service is the full one in the first three rows, at 93 to 103% of its CPU, and has some room in the last, at 87 to 88%. The page times of the first three rows differ more between two runs than between rows, so they say nothing about a single switch.

### Tried and did not help

A change stayed if it took at least 15% off the CPU of a paid order at 3 orders a second, or if it decided whether a higher rate holds. These did neither and are not in the code:

| Tried | Why it looked promising | Measured |
| --- | --- | --- |
| Stop recording every checkout step in Temporal's visibility table, which has 74 indexes | The writes were thought to be most of the CPU of Temporal's database | 13% less CPU in that database, none less in total |
| Keep activity slots free, so that Temporal returns an activity together with the workflow step that scheduled it | It is on by default and never happened: the default pollers hold every slot while they wait. SDK 1.25.0 also ignores the documented `maxConcurrentActivityTaskPolls`; only `activityTaskPollerBehavior` has an effect | An activity starts after 0 ms instead of 4 to 9, but an order costs 186 ms of CPU instead of 189, and at 10 orders/s nothing changes |
| Spread retries out further, with jitter | Retries were thought to keep an overloaded checkout down | It falls over without any retry as well: 40 and 44% of buyers gave up when none retried, 34 and 35% when all followed `Retry-After` |
| Poll the order's status less often | Polling was thought to use up the order-service | About 4 ms of CPU a request. Polling at a fixed 2 s or ever more slowly made no difference to an overload |
| Vacuum the visibility table more often, in smaller pieces | A vacuum was thought to be what tips checkout over | With a vacuum forced in the middle of 4 orders/s, 3 runs of 3 held, at the same CPU an order and the same time to `PAID` |
| Vacuum `orders` ten times slower, with a cost delay of 20 ms instead of 2 | Its vacuum uses up the CPU of `order-postgres`, and refusals were slow for as long as it ran | The database was still out of CPU for 12 and 21 s, and the slowest hundredth of refusals took 907 and 1,410 ms |
| 256 gateway connections to each api instead of 64 | Requests might wait at the gateway, where the api cannot refuse them | 10 ms off a refusal that takes 30 |
| 20 database connections for the inventory-service instead of 10 | A sale of one SKU might run out of them | The 10 were all in use for 3 of 1,500 seconds |

### Local controlled rig

The same stack on one machine, with every container's CPU and memory capped so that a run can name the layer that gave out. The numbers in this section come from an earlier harness that is no longer kept. Its successor, behind [Runtime sizing](#runtime-sizing), uses nearly the same caps but also pays its orders, so do not compare its checkout numbers with the tables below. The catalog here had no product images, so the read figures leave out the cost of signing image URLs; [Runtime sizing](#runtime-sizing) has the figures with images.

**Rig.** Apple M4 (10 cores, 16 GB), macOS 26.6.2, OrbStack 7.2.12 with its VM left at 10 CPUs and 7.8 GiB, k6 2.1.0 on the host. A compose overlay caps the stack at 6.00 CPUs, shared by each container's measured demand, and pins what a run depends on: the api's `HTTP_MAX_IN_FLIGHT=48`, `DB_POOL_MAX=10` per service, the IP throttle off, a 2-hour access token (the 5-minute default expires mid-run) and the inventory lock strategy. Measured on the application code of `adec28e` plus the connection-pool gauges committed with these numbers.

| Container | CPUs | Memory |
| --- | ---: | ---: |
| app (the api) | 1.00 | 512 MiB |
| order-service | 0.75 | 512 MiB |
| gateway (Caddy) | 0.40 | 128 MiB |
| postgres (the api's) | 0.40 | 512 MiB |
| user-service | 0.40 | 384 MiB |
| temporal | 0.40 | 768 MiB |
| inventory-service | 0.35 | 256 MiB |
| the id minting service, since removed | 0.30 | 128 MiB |
| order-postgres | 0.30 | 256 MiB |
| redis | 0.25 | 640 MiB |
| temporal-postgres | 0.25 | 384 MiB |
| inventory-postgres | 0.20 | 256 MiB |
| the other 12: payment, the user and id stores, search, object storage, mail, observability | 1.00 | |

**Method.** A breakpoint run offers an open-model arrival rate in five-minute steps. A step meets the objective when under 0.1% of its requests end `5xx` or shed and under 1% take longer than 250 ms; `R_sustain` is the top of the unbroken run of such steps from the bottom, and `R_knee` the first step where p99 passes twice `R_sustain`'s or served throughput stops following the offered rate. The saturated layer is whatever sat at 85% of its limit or more at the knee: CPU against its cap, a pool's checked-out connections, the api's in-flight slots. Every run is done twice, and a pair agrees when it serves within 10% at the same level. Every run that places orders starts from a reset that terminates the open sagas, clears the in-flight orders and stock holds, and restarts Temporal: without the restart Temporal's memory carried over from run to run until it was OOM-killed mid-arm.

| Profile | `R_sustain` | `R_knee` | Saturated layer | Runs |
| --- | --- | --- | --- | --- |
| read (catalog list and detail) | 800 req/s, p99 6–7 ms | 1600 (p99) | the api's in-flight limit, full from 800 on, with the api at 37–64% of its CPU | 800, 1200, 800 |
| mixed (browse, cart, checkout, order reads) | 400 offered, 480 req/s served, p99 87 ms | 800 (p99) | the api's in-flight limit from 400, its DB pool from 600 (up to 33 waiters), the api's CPU at 97% at 800 | 400, none |

The read profile's boundary sits on its error budget: at 1200 the shed and `5xx` share was 0.08–0.14% against the 0.1% objective, so one run of three held 1200. The api sheds before it runs out of CPU. The mixed pair disagrees only on its first step. Each account places its three allowed orders in the first minute, 900 checkouts at about 15 a second, which is the saga's ceiling: in one run the burst cleared, in the other it broke the first step's objective (1.1% `5xx`, a client p99 of 9.6 s). From the second step up the two runs agree: 478 and 480 req/s served at 400, p99 88 and 87 ms.

**Stock contention.** One SKU, 200 buyers, a fixed checkout rate for five minutes, each arm twice with the second pass in reverse order, the three reservation strategies interleaved, on the code that added the conditional one. In `c1` the stock never runs out and the 3-order cap ends each buyer at 3 orders (600 in all); in `c2` the stock is 500, so after it is gone every checkout still runs a saga whose Try is refused. The conditional strategy's other statement order, the `UPDATE` before the hold insert, ran as a fourth arm in the same matrix and measured the same, so it is left out of the table.

| Mode · rate | Strategy | Placed | Checkouts answered `503` | `POST /orders` p99 | Try p99 | temporal-postgres CPU | Pair |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| c1 · 5/s | pessimistic | 600 | 0.0% / 0.0% | 1073 / 188 ms | 23 / 9 ms | 40% / 28% | 0.1% |
| c1 · 5/s | optimistic | 600 | 0.0% / 0.0% | 604 / 397 ms | 21 / 13 ms | 33% / 28% | 0.1% |
| c1 · 5/s | conditional | 600 | 0.0% / 0.0% | 769 / 249 ms | 25 / 16 ms | 24% / 20% | 0.1% |
| c1 · 10/s | pessimistic | 600 | 0.0% / 2.4% | 113 / 788 ms | 9 / 25 ms | 11% / 29% | 0.5% |
| c1 · 10/s | optimistic | 600 | 1.6% / 0.0% | 1983 / 447 ms | 20 / 10 ms | 19% / 28% | 0.3% |
| c1 · 10/s | conditional | 600 | 0.0% / 0.0% | 202 / 147 ms | 9 / 9 ms | 10% / 27% | 0.0% |
| c1 · 20/s | pessimistic | 600 | 0.0% / 0.2% | 111 / 1455 ms | 25 / 72 ms | 10% / 8% | 0.5% |
| c1 · 20/s | optimistic | 598 / 588 | 73.2% / 59.0% | ≥ 2.5 s | 74 / 134 ms | 96% / 46% | **21.5%** |
| c1 · 20/s | conditional | 476 / 588 | 83.6% / 53.3% | ≥ 2.5 s | 25 / 156 ms | 96% / 39% | **50.8%** |
| c2 · 5/s | pessimistic | 499 / 500 | 14.9% / 0.0% | ≥ 2.5 s / 147 ms | 72 / 8 ms | 52% / 23% | 9.8% |
| c2 · 5/s | optimistic | 500 | 0.0% / 0.0% | 149 / 180 ms | 9 / 9 ms | 18% / 18% | 0.1% |
| c2 · 5/s | conditional | 500 | 0.0% / 0.5% | 469 / 205 ms | 8 / 8 ms | 37% / 18% | 0.3% |
| c2 · 10/s | pessimistic | 500 | 0.0% / 0.0% | 493 / 302 ms | 6 / 8 ms | 30% / 29% | 0.1% |
| c2 · 10/s | optimistic | 500 | 0.6% / 1.9% | 1952 ms / ≥ 2.5 s | 8 / 7 ms | 49% / 45% | 0.8% |
| c2 · 10/s | conditional | 500 | 0.0% / 0.0% | 367 / 556 ms | 7 / 8 ms | 27% / 37% | 0.4% |
| c2 · 20/s | pessimistic | 500 | 0.0% / 5.2% | 871 ms / ≥ 2.5 s | 8 / 7 ms | 57% / 78% | 2.9% |
| c2 · 20/s | optimistic | 500 | 35.5% / 0.1% | ≥ 2.5 s / 985 ms | 16 / 8 ms | 71% / 57% | **26.6%** |
| c2 · 20/s | conditional | 499 / 500 | 39.6% / 0.7% | ≥ 2.5 s / 2413 ms | 10 / 9 ms | 68% / 58% | **27.9%** |

Each cell is run 1 / run 2; the `POST /orders` p99 is the server-side route p99, whose top histogram bucket is 2.5 s, and the Try p99 is the inventory-service's Try transaction. After every arm the SKU had exactly as many units reserved as held reservations, and never more than its stock; where Placed falls a few short of that, a checkout held its stock after its client had already been answered `503`.

The reservation strategy is still not where checkout runs out. The inventory database had at most one lock waiter in any run, the inventory-service peaked at 15% of its CPU and its Postgres at 7%, and the inventory-service answered three Try errors across all 48 runs. Below 20/s every strategy holds what it should with the Try's p99 between 5 and 25 ms in every run the saga kept up with; the optimistic path lost 3 to 79 CAS rounds a run in `c1` without a single `CONTENDED` answer. Optimistic ran temporal-postgres hottest at `c2` 10/s (45–49% against 27–37%) and was the only strategy to answer any checkout `503` there (0.6–1.9%); the earlier two-strategy matrix on this rig showed the same direction at `c2` 20/s (92–93% against 62–76%), which this one did not repeat.

`c1` and `c2` at 20/s are bistable, which is why the four pairs in bold disagree. In `c1` the 600 orders arrive in the first 30 seconds, each with its saga; if temporal-postgres keeps up, the rest of the run is cheap cap refusals. In `c2` a refused checkout frees its buyer's place, so sagas keep arriving at 20/s for the whole run, at the top of the saga store's 15–20/s. Either way, a run that tips stays at temporal-postgres's CPU limit to the end: a checkout that gets no answer in time ends `REJECTED`, which frees its place under the cap, so the buyer's next attempt starts another saga. Under overload a failed checkout adds a saga instead of shedding one. Which run tips is not the strategy's doing: pessimistic held all four of its 20/s runs here, while in the earlier matrix on the same rig it collapsed in both `c1` runs at 20/s (57% and 43% of checkouts answered `503`) and optimistic in one run at 10/s and one at 20/s.

**Registration** is bound by argon2. user-service sits at 100% of its 0.4 CPU from 4 concurrent registrations, so more VUs only queue. 20% of the attempts reuse an email.

| VUs | Registrations/s | Client p50 · p95 | `5xx` | Pair |
| ---: | ---: | --- | ---: | ---: |
| 4 | 8.0 / 7.9 | 489 · 906 ms / 491 · 991 ms | 0 | 1.6% |
| 8 | 7.1 / 6.7 | 1103 · 1797 ms / 1195 · 1997 ms | 0 | 3.7% |
| 16 | 6.7 / 6.8 | 2304 · 3400 ms / 2221 · 3500 ms | 1 / 5 | 0.7% |

### Order lists at one and ten million orders

`EXPLAIN (ANALYZE, BUFFERS)` of the queries `GET /orders` and `GET /admin/orders` run at page size 20 (`LIMIT 21`: one row past the page says whether another follows), over synthetic orders from the order-service's `db:seed:perf-orders`. They ran in a throwaway Postgres 16.15 container with `order-postgres`'s settings (`shared_buffers` 128 MB), on the same machine as the rig with the rest of the stack running, on `15d7a01` plus the cursor and the indexes committed with these numbers. "Before" is the index set up to migration `0001`, "after" is `0002`. Each state was vacuumed and analyzed first, and each query ran twice at 1M and four times at 10M. The buffer counts matched run for run within 0.5%, and the times are medians. Seven in ten orders are `PAID` and 2% `PENDING`, and the busiest buyer holds 21,544 orders at 1M and 215,442 at 10M. The seed's statuses do not depend on age, so one more case gave the oldest 3% of orders a status of their own and put the seeded statuses back afterwards; those rewrites grew the 10M table by about 3%. Page 500 is `OFFSET 9980`, or the cursor of the row just before it.

| Query (buffers · ms) | 1M before | 1M after | 10M before | 10M after |
| --- | ---: | ---: | ---: | ---: |
| buyer, page 1 | 8,957 · 14 | 24 · 0.04 | 92,850 · 159 | 26 · 0.11 |
| buyer, page 500 by `OFFSET` | 9,280 · 17 | 9,370 · 20 | 92,850 · 172 | 10,364 · 24 |
| buyer, page 500 by cursor | 8,957 · 10 | 25 · 0.05 | 92,850 · 156 | 25 · 0.08 |
| admin, page 1 | 14,374 · 157 | 24 · 0.04 | 157,200 · 1,701 | 24 · 0.22 |
| admin, page 500 by `OFFSET` | 14,374 · 247 | 10,042 · 8.8 | 157,200 · 4,095 | 10,042 · 21 |
| admin, page 500 by cursor | 14,316 · 161 | 24 · 0.03 | 157,140 · 2,044 | 24 · 0.03 |
| admin `status=PAID`, page 1 | 14,374 · 117 | 24 · 0.05 | 157,200 · 1,257 | 25 · 0.13 |
| admin `status=PAID`, page 500 by cursor | 14,316 · 118 | 24 · 0.04 | 157,140 · 1,351 | 25 · 0.10 |
| admin `status=PENDING`, page 1 | 12,948 · 21 | 24 · 0.06 | 128,700 · 298 | 25 · 0.08 |
| admin, a status held by the oldest 3%, page 1 | 585 · 16 | 24 · 0.13 | 7,900 · 104 | 25 · 0.17 |
| buyer count (page mode) | 8,957 · 11 | 9,047 · 7.0 | 92,825 · 166 | 93,706 · 199 |
| admin count (page mode) | 1,553 · 19 | 14,286 · 23 | 510,200 · 242 | 157,110 · 292 |
| admin `status=PAID` count (page mode) | 14,286 · 20 | 14,286 · 22 | 6.8M · 912 | 6.8M · 519 |

A cursor page reads 24–26 buffers whether it is page 1 or page 500, at a million orders or ten, with or without a status filter. Page 500 by `OFFSET` reads about 10,000 buffers, roughly one per skipped row, and that grows with the depth, which is what the `page ≤ 10000` cap bounds. Before `0002`, every list read sorted all its matches: page 1 for the busiest buyer read all 215,442 of their orders, and the admin queue ran a parallel scan of the whole table, 1.3 to 4.1 seconds at 10M.

What page mode still pays for is its count, and the new indexes do not change it. The buyer's count reads the same 93,000 pages before and after, the admin count the whole table, and `status=PAID` walks 6.8 million index entries, 0.4 to 1.0 seconds at 10M, past the 500 ms this measurement set as a count's budget. Those times depend on the page cache, not the plan: the buyer's count read the same pages in 121 to 454 ms across runs. An admin's page 1 at 10M therefore costs a count of 0.2 to 1.0 seconds plus a 0.2 ms page, and the rest of the list should be walked by cursor. Dropping `idx_orders_user` removed the admin count's cheapest path, an index-only scan of a deduplicated single-column index, and the planner now counts with a parallel table scan in about the same time. An index-only scan's buffer count includes a visibility-map check per entry, so those cells do not compare with a table scan's.

A status filter needs an index of its own. With only `(created_at, id)`, the planner assumes a status is spread evenly over time, walks that index from the newest end and checks each row's status in the table. That costs 1,364 buffers for the 2% that are `PENDING`, but 9.7 million buffers and 15 to 19 seconds at 10M when the status sits among the oldest 3% of orders, against 7,900 buffers and 0.1 to 0.4 seconds before `0002`. `idx_orders_status_created_id` serves every status in 25 buffers. `idx_orders_status_placed_at` stays, for the sweep of orders stuck in `RESERVING`, which orders by `placed_at`.

`0002` built its three indexes on 10M orders in 10 to 11 seconds, with writes to `orders` blocked meanwhile: 309 MB for `(created_at, id)`, 390 MB for the buyer's and 402 MB for the status's, beside a 1.2 GB table. The seeder's top-up from 2.1M to 10M added 7.9 million orders in about 10 minutes with the secondary indexes dropped. Into the fully indexed table the same top-up ran at about 75 seconds per 100,000 orders, because every row lands at a random place in five indexes.

## Security

| Problem | Approach | Where |
| --- | --- | --- |
| **Immediate JWT revocation** | Stateless ES256 access tokens, signed by the user-service and checked against its JWKS, carry `{sub, role, jti, sid, epoch}` and are re-checked per request with two Redis reads, against a denylist of tokens (`jti`) and sessions (`sid`: a logout, or a session ended from another device) and then a per-user epoch (every token issued before a logout-all or password change). When Redis fails between the revoke's commit and the denylist write, a reconcile pass writes it within 5 s. The user-service is the only writer of those keys; the api only reads them | `packages/auth-verifier/src/access-token.verifier.ts` |
| **Token delivery and CSRF** | The access token goes in the JSON body (Bearer is CSRF-immune). The refresh token goes **only** in an `httpOnly; SameSite=Strict; Path=/auth` cookie, paired with a signed double-submit CSRF cookie enforced on the two routes that consume it (refresh, logout). Login and refresh also return the CSRF token as `csrfToken` in the body, since a page outside `/auth` or on another origin cannot read the cookie, and the client sends it back as `x-csrf-token`. Logout is authorised by the refresh cookie and that pair alone, so it still works after the access token expired. Both live in the user-service; the api takes Bearer only | `apps/user-service/src/modules/user/interface/security/csrf.guard.ts` |
| **Brute force** | Three Redis-backed tiers with different keys: `default` by IP (100/60s app-wide floor; tightened to 20/60s with a 5-min block on the routes that take an email — login, register, resend-verification, forgot-password — and to 30/60s on the other token-consuming auth routes), `account` by IP + SHA-256(email) on those email routes (5/15min, 15min block), `user` by authenticated id on checkout, payment-session creation and cancel (10/60s) — the tier an attacker cannot outrun by rotating IPs. With Redis down, hung or full, each process counts the same tiers itself, so the limits loosen by the replica count but never switch off | `packages/platform/src/throttler/throttler.constants.ts` |
| **Brute force from many IPs** | Failed logins are also counted per email alone, in one Lua script that runs before the hash, so 100 parallel guesses hash 5 passwords. From the fifth attempt each closes the account for 30 s, doubling to 15 min, to the right password too; networks the owner has logged in from are exempt, so an attack does not lock them out | `apps/user-service/src/modules/user/infrastructure/redis-login-backoff.ts` |
| **Hashing as a denial of service** | A bounded number of argon2 hashes run and wait, and the next login gets `503`, never a false "wrong password". Unbounded, 96 waiting hashes on 0.4 CPU held DNS lookups and token signing for 4 to 6 s | `apps/user-service/src/modules/user/infrastructure/hashing-slots.ts` |
| **Personal data in logs** | A failed query's error carries its parameters. They are cut from log lines, Sentry events and spans, and an e2e test fails real queries carrying a marked email and hash and reads what the process printed | `packages/platform/src/observability/logging/query-error-scrubber.ts` |
| **User enumeration** | `forgot-password` and `resend-verification` always answer `202`. Login runs a real argon2 verify against a cached dummy hash on the unknown-email branch, so the timing of "no such user" matches "wrong password" | `apps/user-service/src/modules/user/application/use-cases/login-user.use-case.ts` |
| **Webhook authenticity** | HMAC-SHA256 over the **raw request bytes** (`rawBody: true` — the JSON parser would re-serialize and break the signature), constant-time compare, plus a `±PAYMENT_WEBHOOK_TOLERANCE_SEC` replay window. Never throttled, so a burst of legitimate gateway retries is never rate-limited away. It is the payment-service that verifies it, behind the gateway's `/webhooks/payment` route | `apps/payment-service/src/modules/payment/infrastructure/gateway/hmac-signature.ts` |
| **Metrics endpoint disclosure** | A wrong or missing `METRICS_TOKEN` returns a plain `404`, never `401` — a `401` confirms the endpoint exists to anyone probing. (With no token configured at all, `/metrics` is open in development and `404` in production.) | `packages/platform/src/observability/metrics/metrics.guard.ts` |

## Data modelling

| Problem | Approach | Where |
| --- | --- | --- |
| **UUIDv7 ids, minted in process** | Two databases write events into one inbox that tells them apart by id, so an id has to be unique across services with nothing shared between them. UUIDv7 gives that from random bits, and its time prefix keeps inserts at the end of the index. It replaced a minting service with leased node ids: two more things to run, and a `503` on every write whenever either was down ([decision record](./system-architecture.md#ids-are-uuidv7-minted-in-process)) | `packages/platform/src/identity/uuid-v7.generator.ts` |
| **One spelling per id** | Postgres reads a uuid in any case and with or without hyphens, but a `Map` key, an advisory-lock key and a Redis key compare text. So every inbound edge accepts the hyphenated form alone and lower-cases it, and the code behind it can compare strings: two spellings of one buyer wait on one lock, and two lines for one SKU are caught as a duplicate | `packages/kernel/src/entity-id.ts` |
| **Money** | Integer minor units (VND đồng, USD cents) in a `Money` value object — never a float. Cross-currency operations throw rather than coerce. The order total is computed once from the lines and then persisted, never recomputed against a live price | `packages/kernel/src/money.vo.ts` |
| **Media lifecycle as stock reservation** | An upload commits to something before knowing whether the caller will finish, so it is modelled like a stock hold: `PENDING → READY → ATTACHED → DETACHED`, plus `SWEEPING` as a terminal claim. `expires_at` is `NULL` in exactly one state (`ATTACHED`) — an asset no sweep can select is exactly what that state needs and exactly the leak every other state must not have | `apps/api/src/modules/media/domain/asset-state-machine.ts` |
| **Deleting bytes safely** | The sweep commits its `SWEEPING` claim **first**, then deletes the object, then the row. A crash mid-way leaves an orphan row whose object is gone — re-scannable, and deleting an absent object is a no-op. The other order leaves bytes nobody has a pointer to: unfindable and paid for indefinitely | `apps/api/src/modules/media/application/use-cases/sweep-abandoned-assets.use-case.ts` |
| **Deadlock avoidance** | Attaching an image claims the asset and writes the link row in one transaction, always taking `product_images` before `media_assets`, so two concurrent edits of the same asset cannot deadlock | `apps/api/src/modules/product/infrastructure/catalog/drizzle-catalog-admin.repository.ts` |

## Observability

Three pillars plus error tracking, wired **around** the Clean Architecture core — `domain` and `application` import none of it, and `arch:check` fails the build if they start to.

- **Logs** — structured JSON via `nestjs-pino`. Every line of a request carries the same `requestId` (`nestjs-cls` + `AsyncLocalStorage`), echoed as `x-request-id`, so a support ticket quoting a header reaches the exact lines that served it. Always to stdout; with `LOKI_URL` set, every line is also pushed to Loki through a pino worker, so a slow or dead Loki never blocks a request ([logging conventions](./code-standards.md#where-the-lines-go)). Email is deliberately *not* in the shared redaction list — the auth audit trail is supposed to record it, and the Sentry sink strips it separately.
- **Metrics** — `GET /metrics`, token-guarded. Default process metrics, RED HTTP metrics with `route` as a path template rather than a raw id (cardinality is a cost that only shows up later, in a Prometheus that has stopped being queryable), and business counters. Metric emission can never throw into a business flow: a telemetry failure must not become an order failure.
- **Traces** — OpenTelemetry, off by default. The SDK loads via `node --import ./dist/instrumentation.js` *before* Nest boots, so auto-instrumentation patches `http`/`express`/`pg`/`ioredis` before those modules are required. In the order-service a trace also crosses the checkout saga's Temporal workflow and its activities; with the SDK off the interceptors still run, but their spans go nowhere.
- **Errors** — Sentry, off unless `SENTRY_DSN` is set; it reuses the app's own OTel SDK (`skipOpenTelemetrySetup`) rather than starting a second one, which would duplicate every span.

Alerting ships as code: eight Prometheus rule files (multi-window burn-rate SLOs, resilience, auth and mail, log pipeline, checkout saga, queue consumers, scrape targets, datastores) with matching `promtool` unit tests that pin both **firing and clearing** behaviour, run in CI.

**The checkout saga** reports through the order-service's own `/metrics`, since Prometheus never scrapes Temporal. Activities count each step and compensation (`saga_step_total`, `saga_compensation_total`); at scrape time the order-service reads from Temporal the open sagas per step, the overdue ones, the abnormal closes and the task queue's pollers and backlog, all within 2s, and reports `checkout_saga_engine_up` 0 with the rest withdrawn when it cannot. An invariant checker compares each settled order with its stock and payment participants every minute and reports what disagrees by kind, and `order_overdue_oldest_seconds`, read from the orders themselves, catches an order whose saga closed or vanished before settling it. Alongside it, the BullMQ queue gauges (`messaging_queue_jobs`, `messaging_queue_oldest_waiting_seconds`, one series per queue) cover `order-events`, which carries `payment.authorized` to the saga, and `api-events`; `payment_authorized_uncaptured_oldest_seconds`, the money held on cards, comes from the payment-service. The order-service's readiness includes Temporal and the api's and the gateway's do not, so a Temporal outage stops checkout and the order-service's deploy without taking catalog or cart out of rotation; `CheckoutSagaEngineDown` and `CheckoutSagaWorkerStalled` are the Temporal signals, and `OrderScrapeDown` covers the case where every other checkout alert is blind. The api, the inventory-service, the payment-service and the user-service are scraped as their own jobs: `ApiScrapeDown`, `InventoryScrapeDown`, `PaymentScrapeDown` and `UserScrapeDown` page when one goes dark, `CircuitBreakerOpen{breaker="inventory-service"}` and `CircuitBreakerOpen{breaker="payment-service"}` when the order-service stops calling it, and the SLO recording rules count only the public routes of the api, the order-service and the user-service. Each alert has its section in [RUNBOOK → The checkout saga](../RUNBOOK.md#its-alerts).

**On Railway**, `.railway/railway.ts` deploys Prometheus, Loki and Grafana next to the services. Prometheus scrapes the `/metrics` of the api, the order-service, the inventory-service, the payment-service and the user-service and Loki's own push metrics; every Node service pushes its logs to Loki, whose chunks live in a Railway bucket with a 30-day retention. Grafana is the only public part of the stack and requires a login. Traces go to Grafana Cloud, scrubbed in each process before they leave, and a log line's `traceId` links both to that trace's log lines across services and to the trace itself ([RUNBOOK → Traces in Grafana Cloud](../RUNBOOK.md#traces-in-grafana-cloud)). The local stack, with Jaeger for traces, is in [local-development.md](./local-development.md#local-observability-stack).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./diagrams/observability-dark.svg">
  <img alt="Observability on Railway: Prometheus scrapes the /metrics of the api, order-service, inventory-service, payment-service and user-service; every Node service pushes logs to Loki, which stores chunks in the loki-chunks bucket; Grafana, behind a login, queries Prometheus and Loki" src="./diagrams/observability.svg">
</picture>

## Testing on real infrastructure

The integration tier wires each app to real infrastructure, with no database mocking. A single `globalSetup` boots **Postgres + Redis** once per run, applies the committed migrations to a template database and clones one database per worker from it; the media, search and mail suites additionally boot **MinIO, Elasticsearch and Mailpit** per spec file, kept out of `globalSetup` so unrelated files never wait on containers they don't use. So the suite exercises real S3, a real search engine and a real SMTP server. Each worker gets its own Postgres database and its own Redis logical database.

Details worth stealing: the e2e app factory quarantines the developer's `.env` so a local file cannot change test behaviour; the order-service's suites run against in-memory inventory-service, payment-service, api and user-service stubs that pass the same contract cases (`@jcool/internal-contracts/testing`) as the real services and can fail, hang or answer busy rows on any route on cue, beside a real Temporal dev server; each spec file gets its own BullMQ keyspace; webhook fixtures are signed by the **production** signer, so verification runs unmocked against a test secret; and Redis outages are scripted rather than mocked.

The system tier runs production images on a Docker network. For the api behind the gateway, it checks that each route returns the same status and headers as calling the api directly. It also checks that the throttle keys on the address the edge reported, that no spelling of `/internal` gets through, and that no token or credential reaches the access log.

The order-service's system test is the whole checkout in containers: Postgres, Redis, Temporal, the gateway and every service as its production image, Toxiproxy on the order-service's calls to the stock and payment services, and a stateful fake Stripe with idempotency keys, signed webhooks and injectable faults. It kills or stops containers mid-saga, cuts and delays the internal calls, makes Stripe hang or fail, redelivers the webhook, and after each scenario checks the invariants across the three databases, the fake Stripe and Temporal's visibility. How to run the tiers: [local-development.md → Tests](./local-development.md#tests).

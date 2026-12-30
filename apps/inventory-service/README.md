# inventory-service

Owns stock and the checkout's TCC holds, from its own Postgres (`inventory-postgres`): `stock_levels`, `reservations` and the per-order fence `reservation_orders`. The order-service's checkout saga calls it over `/internal/v1/reservations` and the api reads stock levels over `/internal/v1/stock/availability`; the gateway sends `/admin/inventory*` here and answers `/internal/*` with 404 on the public listener.

## API

| Route | Answer |
| --- | --- |
| `POST /internal/v1/reservations/:orderId/try` | Body `{ lines: [{ variantId, quantity }], holdUntil }`, one line per variant and at most 100 lines, `holdUntil` an ISO timestamp in the future. `201 { outcome: "RESERVED" }`, also for a repeat on a `HELD` order. `409` with `OUT_OF_STOCK`, `CONTENDED` (optimistic retries ran out) or `CONFLICT` (the order is already past `HELD`). |
| `POST /internal/v1/reservations/:orderId/commit` | `HELD` to `COMMITTED`: on-hand and reserved drop together. |
| `POST /internal/v1/reservations/:orderId/release` | `HELD` to `RELEASED`. With no header it writes `FENCED`, so a Try that arrives later is refused. |
| `POST /internal/v1/reservations/:orderId/restock` | `COMMITTED` to `RESTOCKED`: on-hand comes back. |
| `POST /internal/v1/reservations/status` | Body `{ orderIds }`, 1 to 200 ids. `200 { statuses: { [orderId]: status or null } }`. |
| `POST /internal/v1/stock/availability` | Body `{ variantIds }`, 1 to 100 ids. `200 { levels: { [variantId]: level } }` with `IN_STOCK`, `LOW_STOCK` (at most `STOCK_LOW_THRESHOLD` available) or `OUT_OF_STOCK`, which is also the answer for a variant with no level. One query, no lock, never a quantity. |
| `POST /internal/v1/stock/gate/admit` | Body `{ orderId, userId, lines, userLimit, holdMs }`, `holdMs` 1000 to 120000. `200 { decision, soldOut }`: `ADMITTED` keeps a place for the order until its Try or for `holdMs`, `SOLD_OUT` names the variants short, `USER_LIMIT` means the user already holds places for `userLimit` orders, `UNAVAILABLE` means the gate is off or has no Redis. Asking again for the same order replaces its place. An optional `audit: true` has a `SOLD_OUT` checked against Postgres after the answer. |
| `POST /internal/v1/stock/gate/cancel` | Body `{ orderId }`. `204`: the order's place, if it has one, is given back. |
| `GET /admin/inventory/:variantId` | `{ variantId, quantityOnHand, quantityReserved, available }`, `404` with no level. |
| `PUT /admin/inventory/:variantId` | Body `{ quantityOnHand, expectedOnHand? }`, the first 0 to 1,000,000,000. Creates or overwrites the level; `409` below what is reserved. With `expectedOnHand` it only replaces a level that still reads that, and answers `409` otherwise, so a sale since the admin's last read is not undone. For everyday changes use `adjust`. |
| `POST /admin/inventory/:variantId/adjust` | Body `{ delta }`, non-zero and within 1,000,000,000 either way. `404` for a level never set, `409` when it would oversell, go below zero or pass 1,000,000,000. |
| `GET /health/live`, `GET /health/ready`, `GET /metrics` | As in the api. |

A command answers `200 { outcome }` with `APPLIED` or `IDEMPOTENT` (the header was already where it leads), and `409 CONFLICT` from a state it cannot move from. Every route is idempotent per order through `reservation_orders`, so retrying after a lost answer is safe. Anything the participant throws is `503` with `Retry-After: 1` and writes nothing, and the `code` says whose fault it was. `LOCK_BUDGET_EXHAUSTED` means rows another transaction held outlasted `INVENTORY_TRY_LOCK_TIMEOUT_MS`: that is contention on a hot SKU, logged at warn, and the caller's breaker does not count it. `ID_SERVICE_UNAVAILABLE` means a Try could not get its ids from the id-service; only a Try mints, so the breaker that Commit and Release share does not count it either. A bare `503` (a database fault, a pool wait, a statement that ran long without waiting on a lock) is a fault and counts. The lock budget starts after the ids are minted, so a slow id-service cannot spend it.

`/internal/*` takes a bearer token per caller: `INTERNAL_CALLER_TOKEN_ORDER_SERVICE` opens `/internal/v1/reservations` and `/internal/v1/stock/gate`, `INTERNAL_CALLER_TOKEN_API` opens `/internal/v1/stock/availability` alone; a caller on another's route gets `403`. Each `_PREVIOUS` is also accepted while rotating. It is unthrottled: every call comes from a private address. `/admin/*` takes an `ADMIN` access token signed by the user-service, checked against its JWKS, the denylist and the session epoch in Redis; an epoch missing from Redis is read from the user-service with `USER_SERVICE_TOKEN`. An admin write that would break a `CHECK` answers `409`, not `500`: the constraint is the authority on what a level may become, and a violation is a fact about stock rather than a malformed request.

## Stock

The three CHECKs on `stock_levels` (`on_hand >= 0`, `reserved >= 0`, `reserved <= on_hand`) are the oversell guard; the code never trusts its own arithmetic. `INVENTORY_LOCK_STRATEGY=pessimistic` holds row locks; `optimistic` compares a `version` and retries up to `INVENTORY_OPTIMISTIC_MAX_RETRIES` before answering `CONTENDED`, the only strategy that can; `conditional` inserts the holds first and then runs one `UPDATE` per line guarded by the available quantity alone, so concurrent Trys queue on the row lock and only a real shortfall refuses one. A `conditional` Try can answer `OUT_OF_STOCK` while another order's release is still committing, where `pessimistic` would wait for it and hold. Each way one Try spends a single `INVENTORY_TRY_LOCK_TIMEOUT_MS` across every lock wait. Each statement gets `lock_timeout` of what is left of it and a `statement_timeout` 250 ms longer, so a lock wait always ends as the lock error and only a slow statement hits the statement one. A restock sums as bigint and clamps at the column's limit, so a high level cannot make it fail.

`/metrics` labels the reserve by strategy: `inventory_reserve_statements_total` counts each stock `UPDATE` by outcome (`won`, `cas_lost`, `shortfall`, `held`), `inventory_reserve_duration_seconds` times the reserve call and `inventory_try_transaction_seconds` the whole Try transaction, which is how long it can hold a stock row. A statement that timed out on a lock counts nowhere in the first; the Try's `error` outcome in `tcc_branch_total` does.

A sweep releases `HELD` headers whose `hold_until` passed, every `INVENTORY_HOLD_SWEEP_INTERVAL_MS`. It takes `INVENTORY_HOLD_SWEEP_BATCH_SIZE` at a time, oldest first, until none is left or half the interval is spent, and steps over one it could not release until the next run. It only gives stock back; whether the order is over stays the order-service's call.

### The stock gate

With `STOCK_GATE_ENABLED=true` the service keeps a copy of each asked-for variant's available units in Redis (`inv:gate:*`), beside the places of orders admitted but not yet tried, and a Lua script decides one admission over all of an order's lines at once. Postgres still decides who gets the units: the gate only spares a sold-out checkout its order and its saga, so an admitted order can still be refused by its Try, and a Redis without the keys loads them from Postgres on the next question, one query for all the checkouts waiting.

Every Try, commit, release, restock, lapsed-hold sweep and admin write copies the levels it left to Redis after its transaction commits. Each level carries the row's `version`, so a write that arrives late never overwrites a newer one. A copy that fails is counted in `stock_gate_write_failures_total` and does not fail the command; a reconcile re-reads every known variant at boot and every `STOCK_GATE_RECONCILE_MS`, which also picks up stock changed by hand in SQL. Redis gets 150 ms to answer.

An audited `SOLD_OUT` is counted in `stock_gate_refusal_checks_total`. It is `wrong` when Postgres had the units for every line refused, beyond those other orders had places for, and either they had been there for over 200 ms, longer than a settle takes, or the gate still did not know 200 ms later. A level whose copy was only on its way is `right`, and so is a refusal caused by a place that never became a hold. `unknown` means that Postgres or Redis could not be read, or that a later write hid whether the gate had been told. At most three checks run at once, to leave the connections to the Trys, and the rest are `skipped`. The order-service asks for it in `shadow` alone, because the check costs the Postgres read the gate is there to save.

## Ids

Every id is minted by the id-service through `ID_SERVICE_URL` with `x-caller: inventory-service`, before the transaction opens, so no lock waits on the network. There is no local generator in `src/`, and dependency-cruiser keeps it that way.

## Configuration

Besides the platform variables (`NODE_ENV`, `PORT`, `DATABASE_URL`, `DB_*`, `REDIS_URL`, `LOG_LEVEL`, `TRUST_PROXY`, `THROTTLE_*`, `METRICS_TOKEN`, `LOKI_URL`, `SHUTDOWN_GRACE_PERIOD_MS`, `BREAKER_*`):

| Variable | Default | |
| --- | --- | --- |
| `ID_SERVICE_URL` | required | The gateway's internal listener, never a replica. |
| `ID_SERVICE_TIMEOUT_MS` | `2000` | |
| `AUTH_JWKS_URL`, `JWT_ISSUER`, `JWT_AUDIENCE` | required | The user-service's JWKS and the claims it stamps. |
| `USER_SERVICE_URL` | required | For the epoch read only. |
| `USER_SERVICE_TOKEN` | required | The user-service's `INTERNAL_CALLER_TOKEN_INVENTORY_SERVICE`. At least 32 characters. |
| `USER_SERVICE_TIMEOUT_MS` | `500` | |
| `INTERNAL_CALLER_TOKEN_ORDER_SERVICE` | required | The order-service's `INVENTORY_SERVICE_TOKEN`, at least 32 characters. Optional to env validation, but the guard refuses to boot with no caller token at all, and a checkout is refused without this one. |
| `INTERNAL_CALLER_TOKEN_API` | required | The api's `INVENTORY_SERVICE_TOKEN`, at least 32 characters. Without it the service boots and the api shows every stock level as `UNKNOWN`. |
| `INTERNAL_CALLER_TOKEN_ORDER_SERVICE_PREVIOUS`, `INTERNAL_CALLER_TOKEN_API_PREVIOUS` | unset | Also accepted, while that caller moves to a new token. |
| `STOCK_LOW_THRESHOLD` | `5` | Available units at or below which a variant reads `LOW_STOCK`. |
| `STOCK_GATE_ENABLED` | `false` | Off, nothing is written to Redis and every admission answers `UNAVAILABLE`. Turn it on before the order-service's `STOCK_GATE_MODE`. |
| `STOCK_GATE_RECONCILE_MS` | `30000` | 1000 to 60000. |
| `CATALOG_PUBLIC_URL` | required | Public catalog the stock seed lists variants from. |
| `SEED_DEMO_STOCK` | `false` | Read by the pre-deploy step alone: `true` runs the seed after the migrations. |
| `INVENTORY_LOCK_STRATEGY` | `pessimistic` | Or `optimistic` or `conditional`. |
| `INVENTORY_OPTIMISTIC_MAX_RETRIES` | `3` | 0 to 10. |
| `INVENTORY_TRY_LOCK_TIMEOUT_MS` | `2000` | 100 to 30000. Keep it below the order-service's `CHECKOUT_TRY_TIMEOUT_MS`. |
| `INVENTORY_HOLD_SWEEP_ENABLED` | `true` | |
| `INVENTORY_HOLD_SWEEP_INTERVAL_MS` | `60000` | |
| `INVENTORY_HOLD_SWEEP_BATCH_SIZE` | `50` | 1 to 500, per query; a run takes as many batches as fit in half the interval. |

## Scripts

| Script | |
| --- | --- |
| `db:migrate` | Applies `src/database/migrations`. |
| `db:seed` | Gives every variant the public catalog lists a level of 1,000,000,000 if it has none; never touches an existing level. Fails on a catalog that cannot be listed or lists nothing. Railway's pre-deploy (`dist/database/pre-deploy-cli.js`) migrates and, with `SEED_DEMO_STOCK=true`, then runs it best effort, which skips the seed instead. |

## Local

On the host it listens on 3004, with `inventory-postgres` on 5435; the root [Quick start](../../README.md#quick-start) brings both up next to the other services. Alone:

```bash
cp apps/inventory-service/.env.example apps/inventory-service/.env
docker compose up -d inventory-postgres redis
pnpm --filter @jcool/inventory-service build
pnpm --filter @jcool/inventory-service db:migrate
pnpm --filter @jcool/inventory-service start
pnpm --filter @jcool/inventory-service db:seed     # needs the catalog at CATALOG_PUBLIC_URL and the id-service at ID_SERVICE_URL
pnpm --filter @jcool/inventory-service test        # unit
pnpm --filter @jcool/inventory-service test:e2e    # Postgres and Redis via Testcontainers
```

In Compose, `docker compose up -d --build` runs it in-network as `inventory-service:3000` (published on 127.0.0.1:3004) after the one-shot `inventory-migrate`, and the gateway on 8080 routes `/admin/inventory*` to it. Don't run it on the host at the same time: both bind 3004. The order-service reaches it at `INVENTORY_SERVICE_URL` with `INVENTORY_SERVICE_TOKEN`, which must equal `INTERNAL_CALLER_TOKEN_ORDER_SERVICE` here; the api uses the same two names, against `INTERNAL_CALLER_TOKEN_API`.

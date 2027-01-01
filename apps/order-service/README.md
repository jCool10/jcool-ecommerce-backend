# order-service

Owns checkout and orders, from its own Postgres (`order-postgres`): `orders`, `order_items`, `idempotency_keys`, `outbox` and `inbox`. It orchestrates the checkout saga on Temporal, with the inventory-service and the payment-service as its two TCC participants, and it is the only consumer of the `order-events` queue. The gateway sends `/orders`, `/orders/*`, `/admin/orders` and `/admin/orders/*` here; the service has no public domain. Operator procedures are in the [RUNBOOK](../../RUNBOOK.md#the-order-service).

## API

| Route | Answer |
| --- | --- |
| `POST /orders` | Checks out the buyer's cart. Requires `Idempotency-Key`; a retry under the same key replays the first answer. `201` with the order once stock is held, `400` for a missing key, an empty or unpurchasable cart or a line above 10 units of one SKU (the cart's clamp means only a defensive path reaches the last), `409` for a key still in progress, 3 orders already in flight or missing stock (the available count is never disclosed), `422` for a key reused with another request, or with `message.code` `ORDER_TOTAL_TOO_LOW` for a total under `CHECKOUT_MIN_TOTAL_MINOR` (no order is written), `503` with `Retry-After` when the saga gave no answer within `CHECKOUT_RESERVE_WAIT_MS` or the api could not be read (retry with the same key). |
| `GET /orders`, `GET /orders/:id` | The buyer's own orders, newest first, `pageSize ≤ 100`, in one of two modes (below). Another buyer's order and a `REJECTED` one answer `404`. |
| `POST /orders/:id/pay` | `201` with a manual-capture Stripe Checkout Session that dies at the order's payment deadline: a new one, or the one still open, which is returned until the deadline however little time is left. `409` when the order is not `PENDING`, its deadline has passed, or no session is open and too little of the window is left for a new one; `422` with `message: { code: "PAYMENT_REFUSED", reason }` when Stripe will never take this charge; `502` when the payment-service or Stripe failed. |
| `POST /orders/:id/cancel` | Cancels a `PENDING` order: the saga releases its stock and closes the session or voids the card hold before the `200`. `200` with the order, also for one already cancelled, so no idempotency key is needed; `409` once payment is being taken or the order has settled otherwise; `503` with `Retry-After` when the saga gave no answer within `CHECKOUT_CANCEL_WAIT_MS`. |
| `GET /admin/orders`, `GET /admin/orders/:id`, `POST /admin/orders/:id/cancel` | The same for an admin, over every buyer; the list filters by `status` and `userId`, in the same two modes. A force-cancel runs the identical use case, so an admin cannot reach an outcome a buyer's own cancel could not — only the audit reason differs (`admin:cancel` vs `user:cancel`). |
| `POST /admin/orders/:id/refund` | Admin only, no body. Refunds a `PAID` order in full and puts its stock back. `200` with the order once `REFUNDED`, also for one already refunded; `202` with the order (`REFUNDING`, or still `PAID` when the run has not begun) when the refund outlived `REFUND_WAIT_MS`, e.g. Stripe holds it, and finishes on its own; `404` for an unknown order; `409` for an order that took no money, or with `message: { code: "REFUND_FAILED", reason }` when Stripe refused or failed the refund (the order keeps its status); `503` with `Retry-After` when the refund's start could not be confirmed and the order did not move. A repeat, or a second admin, joins the refund already running. A `CANCELLED`, `EXPIRED` or `FAILED` order whose money was taken after all gets it back too, without a run: `200` with its status unchanged. |
| `POST /admin/orders/:id/refund/settlement` | Admin only. Body `{ amountMinor, note }`, `note` 1 to 500 characters. Records that a refund Stripe failed was paid back by hand; it moves no money and does not touch the order. `200` with the order, also for a repeat, which keeps the first record; `404` for an unknown order; `409` with `message.code` `REFUND_NOT_OWED`, `CHARGE_DISPUTED` or `SETTLEMENT_TOO_LOW` (with `owedMinor`); `503` with `Retry-After` when what is owed could not be read, and nothing was recorded. The note may name the buyer, so it is never logged. |
| `GET /health/live`, `GET /health/ready`, `GET /metrics` | As in the api, except that readiness also needs Temporal, and the saga worker `RUNNING` when it is enabled. |

Both lists answer `{ items, total, page, pageSize, totalPages, nextCursor }`. Page mode (`page`, default 1) counts the matches and fills every field. Cursor mode (`cursor` = the `nextCursor` of a previous page) walks the list by `(created_at, id)` on a matching index, so a deep page costs what page 1 does; it runs no count, and `total`, `page` and `totalPages` are `null` there. Both modes return `nextCursor`, `null` on the last page, so a client can switch to the cursor after page 1. The filters always come from the request, never from the cursor, and a buyer's cursor stays scoped to that buyer. A cursor sent with `page` is `400` with `message.code` `CURSOR_WITH_PAGE`, and one this service did not issue is `400` `INVALID_CURSOR`. Making the three count fields nullable is a deliberate break of the additive-only rule for the published API: a client generated from the earlier document typed them as numbers, and must handle `null` before it sends a cursor.

Every route takes a bearer access token from the user-service. `POST /orders`, `/pay`, both cancels, the refund and its settlement are throttled per IP (30 a minute) and per user (10 a minute); the rest share the default tier. Swagger is at `/docs` when `SWAGGER_ENABLED` is on.

## Order lifecycle

There is no separate "place" call: `POST /orders` takes the order `DRAFT → RESERVING` and waits for the saga's stock Try, which moves it `RESERVING → PENDING` (stock held) or `RESERVING → REJECTED`. From `PENDING` the saga moves it to `CONFIRMING` once a card hold is verified, then `CONFIRMING → PAID` after stock commits and the charge is captured, or `CONFIRMING → FAILED`; `PENDING → EXPIRED` at the payment deadline and `PENDING → CANCELLED` on cancel. `DRAFT → CANCELLED` discards a draft. From `PAID` the refund run moves an order `PAID → REFUNDING → REFUNDED`, or `REFUNDING → PAID` when Stripe failed the refund. `FAILED`, `EXPIRED`, `CANCELLED`, `REJECTED` and `REFUNDED` are terminal, and every edge past `DRAFT` is written by the checkout saga or the refund run alone, under the order row lock with a from-status guard. A buyer never sees a `RESERVING` or `REJECTED` order; a refunding or refunded one they do. Legal edges live in one table; a use case translates a refused transition into `409` at its boundary.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../docs/diagrams/order-lifecycle-dark.svg">
  <img alt="Order lifecycle: POST /orders moves DRAFT to RESERVING, or a discarded draft goes to CANCELLED; the checkout saga writes every later edge: RESERVING to PENDING once the stock Try holds, else REJECTED, hidden from the buyer; PENDING to CONFIRMING on an authorized payment, EXPIRED at the deadline, or CANCELLED; CONFIRMING to PAID once stock commits and the payment captures, else FAILED; the refund run then moves PAID to REFUNDING on an admin refund, REFUNDING to REFUNDED once the money and then the stock are back, or REFUNDING back to PAID when Stripe fails the refund" src="../../docs/diagrams/order-lifecycle.svg">
</picture>

The whole checkout saga is drawn in [engineering-highlights.md → Distributed systems](../../docs/engineering-highlights.md#distributed-systems), and the decision behind it is in [system-architecture.md](../../docs/system-architecture.md#checkout-saga-orchestration-on-temporal-tcc-on-stock-and-payment).

## How a checkout runs

1. A key that already placed an order answers with that order, whatever the cart holds by then. The cart is not emptied by a checkout: the client clears it (`DELETE /cart` on the api), and a new key on a cart left as it was places a second order. Otherwise, before anything is written, the service reads the buyer's cart lines and the SKU views from the api's internal routes (`/internal/v1/carts/:userId/lines`, `/internal/v1/catalog/sku-views`, in batches of 100). Any answer but a `2xx` of the right shape is a `503`; a `4xx` or a body off its contract is logged at error, since it means configuration.
2. One transaction writes the order as `RESERVING` and claims the idempotency key, then the `CheckoutSaga` workflow `checkout-<order id>` starts in Temporal (namespace `TEMPORAL_NAMESPACE`, task queue `TEMPORAL_TASK_QUEUE`). The stock Try runs as a local activity against the inventory-service, within `CHECKOUT_TRY_TIMEOUT_MS` of `placedAt`.
3. The workflow is the only writer of the order's status from there: `PENDING` while it waits for `payment.authorized` or the payment deadline, then commit and capture, or compensation. The payment-service's relay puts `payment.authorized` on `order-events`, and this service's worker signals the saga with it.
4. `order.paid` sends the confirmation mail, with the buyer's address read from the user-service.

With `STOCK_GATE_MODE` set, step 2 first asks the inventory-service's stock gate for a place. `enforce` answers a sold-out cart `409` before an order or a workflow exists, with the same body a refused Try gives; `shadow` refuses nobody and counts what the gate would have said, but waits for its answer all the same. A retry under a key that already placed an order returns that order without asking, and a user at the pending cap is refused before taking a place. Whenever the checkout ends without a hold its place is given back at once. A gate that is off, down or slower than `STOCK_GATE_TIMEOUT_MS` lets the checkout through, and the Try decides as it always did. `stock_gate_decisions_total` counts the answers and `stock_gate_verdicts_total` sets each beside what its Try did. A `sold_out` whose Try then `held` is not always a mistake, since stock can come back in between; in `shadow` the inventory-service also checks each `SOLD_OUT` against Postgres at that moment and counts the mistakes in `stock_gate_refusal_checks_total`.

The reaper hands a `RESERVING` order whose start never reached Temporal back to its saga, and the invariant checker compares settled orders with both participants and only reports; it skips an order whose status or `updated_at` moved while it read them, and judges it on the next run. A `lateAuthorization` run voids an authorization that arrives after its order closed, except on a `PAID`, `REFUNDING` or `REFUNDED` order, whose money was captured once; an order this database does not hold counts as not `PAID`, so such a run never captures; an authorization for an order the database does not hold at all is voided through the payment-service at once, since no saga exists to do it.

## How a refund runs

The admin route starts the `RefundOrder` workflow `refund-<order id>` on the same task queue and worker as the checkout saga, or joins the one already open, whose admin then stays the one recorded; it waits up to `REFUND_WAIT_MS` for the result. Past the wait it answers `202` with the order as it reads: `REFUNDING`, or still `PAID` when the worker has not begun the run yet; calling again joins the same run. Refund activities share the worker's `SAGA_ACTIVITY_CONCURRENCY` slots with checkout, so a slow (not failing) participant on a refund holds a slot for up to its command timeout. A run terminated by hand and replaced by a later call keeps the first admin on the payment-service's refund, while `order.refunded` names the admin whose run finished it. Money first, then stock: the run moves the order `PAID → REFUNDING`, asks the payment-service to refund the captured charge (with the admin's id as `requestedBy`), then has the inventory-service restock the committed units, and finally moves the order to `REFUNDED`, stamping `finalize_reason = admin:refund` and writing `order.refunded` to the outbox in the same transaction. A refund Stripe holds is asked about again from `REFUND_PENDING_POLL_BASE_MS`, doubling up to `REFUND_PENDING_POLL_MAX_MS`; the payment-service's webhook usually settles it first. A refund Stripe refuses or fails puts the order back to `PAID` with its stock untouched, and the payment header `REFUND_FAILED` keeps a repeat from asking Stripe again. Every step retries until it lands; a participant answer the run cannot act on (nothing to refund for a refunding order, a restock of stock that is not committed) is retried as a `RefundConflict` and counted on `saga_step_total{outcome="conflict"}` until it is fixed by hand. `order.refunded` rides the long ladder and mails the buyer once; who refunded it stays in the audit line, not the mail. `order_refunding_oldest_seconds` shows the age of the oldest order still `REFUNDING`. A refund's conflicts (steps `refund_payment` and `restock`) and the two refund invariant kinds (`refunded_without_refund`, `refunded_without_restock`) page through the checkout alerts, and `OrderRefundStuck` tickets a refund still running after an hour ([RUNBOOK → Refunds](../../RUNBOOK.md#refunds)).

## Ids

Row ids are UUIDv7, minted in process behind `ID_GENERATOR` and stored as `uuid`. The inbox takes events of this service's outbox and of the payment-service's and tells them apart by outbox id, which is why an id has to be unique across databases.

## Build

`pnpm --filter @jcool/order-service build` compiles with `tsc` and then writes the workflow bundle, `dist/workflows/checkout-saga.bundle.js`, which the worker loads in production. The image copies `dist` and the migrations; its pre-deploy command is `node dist/database/migrate-cli.js`.

## Configuration

Besides the platform variables (`NODE_ENV`, `PORT`, `DATABASE_URL`, `DB_*`, `REDIS_URL`, `LOG_LEVEL`, `TRUST_PROXY`, `METRICS_TOKEN`, `LOKI_URL`, `SHUTDOWN_GRACE_PERIOD_MS`, `BREAKER_*`, `THROTTLE_ENABLED`, `SWAGGER_ENABLED`, `SMTP_URL`, `MAIL_FROM`, `MAIL_TIMEOUT_MS`), with every default in [`src/config/configuration.ts`](./src/config/configuration.ts) and [`src/config/checkout-saga.config.ts`](./src/config/checkout-saga.config.ts):

| Variable | Default | |
| --- | --- | --- |
| `DB_POOL_MAX` | `32` | Must cover `QUEUE_WORKER_CONCURRENCY` + `SAGA_ACTIVITY_CONCURRENCY` + `SAGA_LOCAL_ACTIVITY_CONCURRENCY` + 5, which is 30 at the defaults; a lower value fails the boot. Per replica, so count them all against `max_connections` ([RUNBOOK](../../RUNBOOK.md#cross-service-settings)). |
| `TRUST_PROXY` | required in production | The per-IP throttle would otherwise key every buyer on the gateway. |
| `AUTH_JWKS_URL`, `JWT_ISSUER`, `JWT_AUDIENCE` | required | What the user-service signs. |
| `USER_SERVICE_URL`, `USER_SERVICE_TOKEN` | required | Session epochs on a Redis miss and the buyer's address for `order.paid` and `order.refunded`. The token is the user-service's `INTERNAL_CALLER_TOKEN_ORDER_SERVICE`, at least 32 characters. |
| `USER_SERVICE_TIMEOUT_MS`, `USER_DIRECTORY_NOT_FOUND_GRACE` | `500`, `10m` | |
| `API_SERVICE_URL`, `API_SERVICE_TOKEN` | required | The api's private address, never the gateway. The token is the api's `INTERNAL_CALLER_TOKEN_ORDER_SERVICE`. |
| `API_SERVICE_TIMEOUT_MS` | `2000` | Per call; its breaker allows 1000 more. |
| `INVENTORY_SERVICE_URL`, `INVENTORY_SERVICE_TOKEN` | required | The token is the inventory-service's `INTERNAL_CALLER_TOKEN_ORDER_SERVICE`. |
| `INVENTORY_COMMAND_TIMEOUT_MS` | `5000` | Commit, release, restock and status; a Try is bounded by `CHECKOUT_TRY_TIMEOUT_MS`. |
| `STOCK_GATE_MODE` | `off` | Or `shadow` or `enforce`. The inventory-service's `STOCK_GATE_ENABLED` comes first. |
| `STOCK_GATE_TIMEOUT_MS` | `500` | 50 to 5000. Past it the checkout goes on without the gate. The inventory-service can take 450 ms to answer, and under that a place granted late can keep a unit from others for 15 s. |
| `PAYMENT_SERVICE_URL`, `PAYMENT_SERVICE_TOKEN` | required | The token is the payment-service's `INTERNAL_CALLER_TOKEN_ORDER_SERVICE`. |
| `PAYMENT_COMMAND_TIMEOUT_MS` | `45000` | A cancel there chains up to four Stripe calls. |
| `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE`, `TEMPORAL_TASK_QUEUE` | `localhost:7233`, `jcool`, `checkout-saga` | Required in production. |
| `TEMPORAL_WORKER_ENABLED` | `true` | |
| `TEMPORAL_WORKER_SHUTDOWN_GRACE_MS`, `TEMPORAL_WORKER_SHUTDOWN_FORCE_MS` | `4000`, `4000` | Part of the shutdown budget below. |
| `TEMPORAL_MAX_CACHED_WORKFLOWS` | unset | Open checkouts each worker keeps in memory. Unset, the SDK derives it from the heap limit: 210 in a 1 GB container, where 400 also fit. Past it every step of a checkout replays its history first ([runtime sizing](../../docs/engineering-highlights.md#runtime-sizing)). |
| `CHECKOUT_MAX_IN_FLIGHT` | `0` (off) | Checkouts waiting for their answer at once, per replica; one more gets `503` with `Retry-After` ([RUNBOOK](../../RUNBOOK.md#checkouts-pile-up-in-the-order-service)). |
| `CHECKOUT_ADMIT_PER_SEC` | `0` (off) | New orders a second over all replicas, counted in Redis; the rest get the same `503`. Asked before the idempotency key is claimed, so a refusal writes nothing, and spent as the order is written, so a retry of one already placed, or an empty cart, costs nothing. It holds against a lasting crowd only with `CHECKOUT_MAX_IN_FLIGHT` × replicas at three times this or less. Without Redis every checkout is admitted ([RUNBOOK](../../RUNBOOK.md#checkouts-pile-up-in-the-order-service)). |
| `CHECKOUT_MIN_TOTAL_MINOR` | `20000` | The smallest total an order is taken for, in VND. Stripe refuses a charge worth under about 0.50 USD, and an order it refuses would hold stock nobody can pay for. |
| Other `CHECKOUT_*`, `SAGA_*` | see `checkout-saga.config.ts` | The payment deadline, the Try and wait budgets, the reaper and the saga's retries. |
| `CHECKOUT_INVARIANT_*` | enabled, every minute; a run rests after each page, so a day of many orders takes longer than that | `CHECKOUT_INVARIANT_NOT_BEFORE` is unset outside a cut-over. |
| `REFUND_WAIT_MS` | `10000` | How long the admin refund waits for its run before answering `202`. |
| `REFUND_PENDING_POLL_BASE_MS`, `REFUND_PENDING_POLL_MAX_MS` | `60000`, `3600000` | The backoff for a refund Stripe holds; max must be at least base and at least `600000`, so a month of polling stays inside Temporal's history limit. |
| `QUEUE_PREFIX` | `bull` | Must equal the payment-service's, or this worker never sees `payment.authorized`. |
| `QUEUE_WORKER_ENABLED`, `QUEUE_WORKER_CONCURRENCY`, `QUEUE_CONSUMER_*` | `true`, `5`, 8 attempts from 1000 ms | |
| `ORDER_PAID_CONSUMER_ATTEMPTS`, `ORDER_PAID_CONSUMER_BACKOFF_CAP_MS` | `15`, `300000` | The long ladder of `order.paid`, `order.refunded` and `payment.authorized`, about 33 minutes. Keep the attempts equal to the payment-service's. |
| `OUTBOX_RELAY_ENABLED`, `OUTBOX_POLL_MS`, `OUTBOX_BATCH_SIZE` | `true`, `1000`, `100` | |
| `RETENTION_IDEMPOTENCY_GRACE_SEC`, `RETENTION_REJECTED_ORDER_DAYS`, `RETENTION_OUTBOX_DAYS`, `RETENTION_INBOX_DAYS` | `3600`, `30`, `30`, `30` | The inbox window has a floor of 7 days. |

Env validation checks every rule between these at boot, among them `SAGA_ACTIVITY_TIMEOUT_MS` above each command timeout plus 5000 and above each breaker timeout. Three rules span services, so nothing checks them ([RUNBOOK → Cross-service settings](../../RUNBOOK.md#cross-service-settings)):

- 4 × the payment-service's `PAYMENT_CAPTURE_TIMEOUT_MS` + 1000 ≤ `PAYMENT_COMMAND_TIMEOUT_MS`.
- The inventory-service's `INVENTORY_TRY_LOCK_TIMEOUT_MS` < `CHECKOUT_TRY_TIMEOUT_MS`.
- `SHUTDOWN_GRACE_PERIOD_MS` + `TEMPORAL_WORKER_SHUTDOWN_GRACE_MS` + `TEMPORAL_WORKER_SHUTDOWN_FORCE_MS` + 1000 + 2 × 5000 (closing the `order-events` worker) + 2000 (the invariant checker's last page) ≤ `drainingSeconds` × 1000 − 1000, with `drainingSeconds` 30 in `.railway/railway.ts`: 26000 ≤ 29000 at the defaults.

## Local

On the host it listens on 3006, with `order-postgres` on 5437. It needs Redis, Temporal and the four services it calls:

```bash
cp apps/order-service/.env.example apps/order-service/.env
docker compose up -d order-postgres redis temporal
pnpm --filter @jcool/order-service build
pnpm --filter @jcool/order-service db:migrate
pnpm --filter @jcool/order-service start
pnpm --filter @jcool/order-service test        # unit, including the workflow replay of replay-histories/
pnpm --filter @jcool/order-service test:e2e    # Postgres, Redis and a Temporal dev server, all started by the suite
pnpm queue:replay-dlq:order --queue order-events   # dry run of order-events-dlq
SCALE=1000000 pnpm --filter @jcool/order-service db:seed:perf-orders   # synthetic orders for query plans
```

`db:seed:perf-orders` writes `SCALE` orders (default 1,000,000, at most 50,000,000) with one to three items each, spread over the last `MONTHS` (default 12), inside Postgres with `generate_series`, then analyzes both tables. Buyers are skewed: the busiest of the 100,000 synthetic ones holds about 2% of all orders. Ids are UUIDv7 stamped with each row's own timestamp, with the order's number where a minted one is random, so a rerun computes the same ids. A rerun with a larger `SCALE` tops up, keeping the rows already there and the first run's window whatever `MONTHS` says. A million orders into an empty table take under a minute, while a top-up into a table that already holds millions runs at the speed of its indexes, about 75 seconds per 100,000 orders at two million. `--clean` deletes every order whose idempotency key starts with `perf-`, items included. It refuses to run with `NODE_ENV=production`.

In Compose, `docker compose up -d --build` runs it in-network as `order-service:3000` (published on 127.0.0.1:3006) after the one-shot `order-migrate`, with `NODE_ENV=production`, and the gateway on 8080 routes the order paths to it. Its tokens there are fixed local values that match the callees'.

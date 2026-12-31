# Code standards

What a change has to satisfy to be accepted here, and the judgment calls behind each gate that the gate's own file cannot state about itself. Every rule below is enforced somewhere executable — a workflow, a lint config, a dependency graph, a schema — and that file is the source of truth for its exact shape; this page only records why it exists and where to find it.

## Gates

Run locally what CI runs, in the order CI runs it — [`../.github/workflows/ci.yml`](../.github/workflows/ci.yml) owns the sequence and comments each step with why it sits there.

Every error-severity rule in a project's `.dependency-cruiser.cjs` and every file-scoped rule in its `eslint.config.mjs` encodes an invariant that is cheap to break by accident and expensive to notice later; each rule's own comment names which one. When a fence blocks a change, the change is wrong far more often than the fence is. Do not widen a rule's scope, add a path exclusion, or reach for an inline disable to get a commit through — a genuinely correct exemption belongs in the rule's own configuration, with a comment stating why, on the model of the composition-root exemption already in [`../apps/api/.dependency-cruiser.cjs`](../apps/api/.dependency-cruiser.cjs) (`shared-no-module-internals`).

Before proposing a change that relaxes a gate, or that "fixes" something that looks like a bug, read [Known limits](./system-architecture.md#known-limits) first — several of those gaps are accepted trade-offs, not oversights, and the reason one is still open is usually stated there.

## Tests

A behavior provable against plain objects is a unit spec beside its source (`src/**/*.spec.ts`). A behavior that only exists once the app is wired to real Postgres, Redis, S3, Elasticsearch or SMTP is an integration suite in that app's `test/integration/`. Do not mock the database to pull an integration concern down into the unit tier — that mock is precisely the thing the integration tier exists to stop trusting. Tiers and what each covers: [`../README.md#testing`](../README.md#testing); how to run them: [`local-development.md#tests`](./local-development.md#tests).

Coverage has two floors per app. `test:cov` floors the unit tier on the `domain`/`application` glob. `test:e2e:cov` runs the unit and e2e tiers under one shared coverage scope, merges the two maps (`vitest --merge-reports`), and floors the merged report on the `infrastructure`/`interface` globs; the packages keep a global unit floor. E2e coverage therefore counts: the scope is declared once in each app's `vitest.config.mts` and imported by its e2e config, and nothing is excluded only because "the e2e tier covers it". Current numbers and globs live in each project's `vitest.config.mts`, not here. A floor is the measured value minus two points (the lower of two runs for merged floors) — raising one after a genuine coverage win is welcome, lowering one so a change fits under it is not. A test deletion is proven with `node scripts/coverage-diff.mjs --before <main's merged report> --after <the PR's>`: it lists every statement and branch arm the deletion uncovers and fails on any of them. Merged reports come from `coverage/merged/coverage-final.json` locally or the `coverage-jcool-<app>` artifact of the CI e2e job.

Only code with no logic or that no tier can measure stays out of the coverage scope: module wiring, entry points, barrels and Drizzle table declarations, migration and seed CLIs that run as their own process, and the checkout workflow, which runs from a bundle inside Temporal's sandbox and is pinned by replay histories instead. DTOs and ports stay in, since several carry mappers, decorators and helpers.

A unit test that repeats what an integration suite already proves on real infrastructure is deleted rather than kept for coverage. What stays at the unit tier is what the integration tier cannot reach: exhaustive state-machine matrices, clock and lease edge cases, the throttler composition, breaker timing, and races staged with deferred promises.

Use `fakePinoLogger()` from `@jcool/testing/fake-pino-logger` in any spec that touches a `PinoLogger`, never a partial stub — its own docstring explains why a partial hides the exact bug a spec is meant to catch. Assert a log line only when the line is the behavior itself: an audit record, a count or level that changes on a state transition, or the only observable output of a failure path. Otherwise assert the outcome and leave the log alone. When a line is the behavior, assert its fields structurally and its level, and pin the exact message only when something outside the code keys on it.

## API conventions

The route contract — status-code semantics, the error envelope, auth per route, and every resource's endpoints — is owned by the [api's README](../apps/api/README.md#api) and the README of each service that serves the route; nothing here repeats it.

One decision the README does not place: `Idempotency-Key` support is not a platform-wide interceptor. The reusable pieces — the canonical request-fingerprint hash and the CLS carrier that lets a transaction flip the stored record in the same unit of work as the write it guards — live in the order-service's [`src/shared/idempotency`](../apps/order-service/src/shared/idempotency/index.ts), but the guard, interceptor and store that enforce it are implemented once, for checkout ([`require-idempotency-key.guard.ts`](../apps/order-service/src/modules/order/interface/require-idempotency-key.guard.ts)), its only consumer today. A new route there that needs the same guarantee reuses the shared utility rather than copying checkout's.

## Naming

`product_variants.id` carries two names, split by the side of the boundary that holds it:

| Name | Used by | Persisted / on the wire |
| --- | --- | --- |
| `skuId` | Cart, Order, Product's catalog side and its published `PRODUCT_SKU_QUERY` port | `cart_items.sku_id`, `order_items.sku_id`; `/cart/items/:skuId`, `/admin/skus/:skuId/price` |
| `variantId` | Prices, the inventory-service and its `INVENTORY_PARTICIPANT` port, and the internal reservations API | `prices.variant_id`, `stock_levels.variant_id`, `reservations.variant_id`; `/admin/inventory/:variantId`, `lines[].variantId` on `/internal/v1/reservations/:orderId/try` |
| `sku` | `product_variants.sku` | The human-readable SKU code (`TSHIRT-RED-M`) — never an id |

A new field takes the name of the side it lives on. The crossing is translated in one place — the order-service's [`order-inventory-participant.http-adapter.ts`](../apps/order-service/src/modules/order/infrastructure/order-inventory-participant.http-adapter.ts) maps `skuId` to `variantId` — never inline in a use case. Both names are persisted and on the wire, so unifying them is a migration plus a breaking API change, not a rename. The one route where they meet, `PUT /admin/skus/:skuId/price`, answers with `variantId`.

### Injected dependencies

A constructor-injected field is named from its type, so `this.<field>` says what it is and what role it plays without a look at the constructor. One type has one name everywhere, and one name never stands for two types.

| Type | Field | Example |
| --- | --- | --- |
| `XRepositoryPort` | `xRepo`, singular | `orderRepo`, `refreshTokenRepo` — never `repo`, never the plural, which is also the Drizzle table's name |
| `XUseCase` | the full verb phrase, no suffix | `checkoutOrder`, `reconcileStaleOrders` — `.execute()` already marks it a use case; `initiateUploadUseCase` only where the class already has a method of that name |
| A module's own `XService` | `xService` | `cartService`, `sessionService` |
| Any other port, adapter or component | the type's name without `Port`, camelCased | `inventoryReservation`, `idempotencyStore`, `outboxWriter`, `paymentGateway`, `idGenerator` |
| `XHealthIndicator` | `xHealth` | `redisHealth`, `leaseHealth` |

Framework and infrastructure handles keep their short names, because each is one type used identically everywhere: `logger`, `metrics`, `db`, `cls`, `config`, `redis`, `cache`, `reflector`, `schedulerRegistry`, `mailer`. A decorator's wrapped delegate is `source` (caching) or `inner` (circuit breaker). Two instances of one type are told apart by role, after their DI token: `domainEventsQueue` and `deadLetterQueue`.

## Migrations

Schema changes are generated, never typed into an existing file: edit the Drizzle schema, run the project's `db:generate`, and commit the emitted `.sql` together with its `meta/_journal.json` entry. This applies per service: each owns a schema, a `drizzle.config.ts` and a migrations journal.

Id columns use `entityId()` from `@jcool/platform/database` (a `uuid`), and a new row's id comes from `ID_GENERATOR`, never from `randomUUID`, which is version 4; ESLint enforces it. An id that arrives in a path, a body or a message goes through `ParseEntityIdPipe`, `@IsEntityId()` or `parseEntityId` first, so what is compared, locked on or written to Redis has one spelling.

A migration that has been merged is immutable. Drizzle records each file's hash in the journal, so an edited file no longer matches what every database that already applied it ran — a correction is a new migration, never an edit.

A new `CHECK` or foreign key on a large table takes two migrations in two deploys: add it `NOT VALID` first, then `VALIDATE CONSTRAINT` in the next. Adding it in one step scans the table under a lock that blocks every write, and for a `CHECK` every read too, while `lock_timeout` bounds only the wait for that lock, not the scan. The two cannot share a deploy, because the migrator runs all pending files in one transaction and holds the first one's lock through the second one's scan. When a deploy fails waiting for a lock, see [RUNBOOK → A migration fails with 55P03](../RUNBOOK.md#a-migration-fails-with-55p03).

Production applies migrations as a release command, separate from application bootstrap; the reasoning and the failure mode it avoids are in [`system-architecture.md#migrations-as-a-release-command`](./system-architecture.md#migrations-as-a-release-command).

## Logging

One logger, one call shape, everywhere a `PinoLogger` is injected: every Node app, `packages/platform` and `packages/messaging` enforce the same rules through their own `eslint.config.mjs`. The framework-free packages (`kernel`, `auth-verifier`, `internal-contracts`, `testing`) never inject one, so the rules don't apply there.

```ts
this.logger.setContext(LOG_CONTEXT); // once, in the constructor
this.logger.warn({ orderId, err: toError(caught) }, 'order settlement failed');
```

Three rules, in the order an author tends to break them:

1. The message is a static string — the group key an aggregator counts occurrences of. Interpolate a value into it and every occurrence becomes its own unique string; the spike an alert would key on disappears.
2. A value goes in the fields object, not the message — `{ orderId }` is queryable, `` `order ${orderId} failed` `` is a substring search.
3. A caught error goes in `err`, normalized through [`toError`](../packages/kernel/src/to-error.ts) — never `${error.message}`, which throws the stack away. The key matters too: a failed query's error carries the statement's parameters, an email or a password hash among them, and the logger strips them only from `err`.

Enforced by `no-restricted-syntax` in each project's `eslint.config.mjs`.

`setContext(LOG_CONTEXT)` runs once, in the constructor, because `PinoLogger` is `Scope.TRANSIENT` — one instance per injection site — so labelling it there cannot leak into another class. `LOG_CONTEXT` is a module-level constant, not `ClassName.name`, because a minifier renames classes and the label is often deliberately shorter than one.

A free function that receives a logger as a parameter has no constructor to label, so it passes `context` per call instead. The lint selector matches a `logger` reached off some object (`this.logger.*`, `x.logger.*`) and deliberately not a bare `logger` identifier, so a free function's call is unfenced by construction. Current instances are whatever today's source has — discover them instead of trusting a list:

```
git grep -nE '(^|[^.[:alnum:]_])logger\.(warn|error|info|debug|fatal|trace)\(' -- 'apps/*/src/**' 'packages/platform/src/**'
```

### Levels

| Level | Means |
| --- | --- |
| `error` | A human must act — something is lost, stuck, or owed |
| `warn` | Degraded but self-correcting, or a client did something wrong |
| `info` | A state change an operator would want in the timeline |
| `debug` | Diagnostic, off in production |

Idle work logs nothing: a sweep that touched zero rows is silence, so a line always means something happened. One line per failure, not one per observer.

### Where a line belongs

Start from what a bug report hands you — a request id, a user, an order — and follow the logs; wherever the trail stops is a missing line. They cluster where an error is swallowed or converted, at a boundary with another system, on a business state change (`info`), in background work with no request line to lean on, on an unusual branch, and around the process lifecycle. It does not belong in `domain/` (log at the caller), or beside an error that already propagates to a layer that logs it — [`HttpExceptionFilter`](../packages/platform/src/interface/filters/http-exception.filter.ts) for a request, a worker's failure path for a job — enrich the error with `{ cause }` there instead. A 4xx message is client contract and is never rewritten to carry an id.

### Who writes the request line

`autoLogging` is off ([`logger-params.ts`](../packages/platform/src/observability/logging/logger-params.ts)), so a request produces exactly one summary line: success through [`CanonicalLogInterceptor`](../packages/platform/src/observability/logging/canonical-log.interceptor.ts), failure through `HttpExceptionFilter`. Health and metrics probes are skipped entirely. Every line also carries `requestId`, `job`, `userId`, `traceId` and `spanId` for free, through the pino mixin in the same file — never re-add these by hand.

### Crashes

Each `main.ts` calls [`logProcessCrashes`](../packages/platform/src/observability/logging/process-crash-logger.ts) so a crash's reason is logged before the process dies, exactly as Node would kill it regardless. Without Sentry, an unhandled rejection becomes an uncaught exception and is logged the same way; with Sentry installed, its own integration keeps the process alive and reports the rejection itself instead.

### Where the lines go

Always stdout. With `LOKI_URL` set, `logger-params.ts` also pushes every line to Loki through a pino worker, so a slow or dead Loki never blocks a request. Labels are kept few and bounded (the `labels` block in the same file); everything else, `requestId` included, stays a field rather than a label, because each distinct label value opens its own Loki stream. Operating it: [`../RUNBOOK.md#logs-in-loki`](../RUNBOOK.md#logs-in-loki).

### `console` and `Logger`

`console.*` and `@nestjs/common`'s `Logger` are banned in application source. The exemptions are CLI scripts that run outside Nest DI, where there is no logger to inject — each app's `eslint.config.mjs` states its own current list under its `no-console` rule.

## Commits and pull requests

Conventional commits (`feat`, `fix`, `refactor`, `test`, …) with a scope when one is meaningful. Work reaches `main` through a pull request whose description states the problem, the approach, the evidence and the risk. CI runs on the pull request and again on `main`; merge once `CI passed` is green, which it is only when every other job is.

Never commit a secret. CI scans the whole history with gitleaks; a reviewed false positive gets a `gitleaks:allow` comment on its line. `.env*` is ignored except `.env.example`: the root [`.env.example`](../.env.example) for the api and one in each service's own directory are the committed templates and the reference for every configuration key. A new environment variable is added to its service's template, with a comment explaining it, in the same commit. The local Prometheus scrape token follows the same pattern: only its `.example` is committed.

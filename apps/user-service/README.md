# user-service

Owns users, sessions and every `/auth` route, from its own Postgres, and signs the ES256 access tokens every other service verifies from its JWKS. It is the only writer of the `auth:*` keys in Redis.

The gateway sends `/auth` and `/.well-known/jwks.json` here; the api serves everything else and only verifies what this service signed.

## API

`/auth/*`: routes, DTOs, status codes, error envelope, cookies (`refresh_token`, `csrf_token` on `Path=/auth`) and throttles. The OpenAPI document is at `/auth/docs` when `SWAGGER_ENABLED` is on.

| Route | Answer |
| --- | --- |
| `GET /.well-known/jwks.json` | Public half of every key in `JWT_ES256_PRIVATE_KEYS`, `alg: ES256`, `use: sig`. `Cache-Control: public, max-age=300`. |
| `GET /internal/v1/users/:id/summary` | `{ id, email, role }`, `404` for an unknown id. |
| `GET /internal/v1/sessions/:userId/epoch` | `{ epoch }` from Postgres, after raising `auth:epoch:{userId}` to it. `404` for an unknown user. |
| `GET /internal/v1/cutover/digest` | `{ csrfSecret, accessTtl, issuer, audience }` as this process loaded them, the secret as a fingerprint only — so a cut-over precheck can compare what is running instead of trusting a dashboard. |
| `GET /health/live`, `GET /health/ready` | As in the api. |
| `GET /auth/verify-email?token=` | The link in the verification mail. Verifies through the same use case as the JSON `POST`, then answers an HTML page; `400` page for an invalid or expired token. |
| `GET /auth/reset-password?token=` | The link in the reset mail. Changes nothing: renders a no-JavaScript form carrying the token. |
| `POST /auth/reset-password/form` | That form's urlencoded submit. Same validation and use case as the JSON `POST /auth/reset-password`; answers an HTML page. |

The three link pages are left out of the OpenAPI document, take the same throttle as their JSON siblings, and answer with `Content-Security-Policy: default-src 'none'; form-action 'self'`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer` (the token is in the URL) and `X-Robots-Tag: noindex`.

`/internal/*` takes `Authorization: Bearer <INTERNAL_API_TOKEN>` from the api, and a token of its own from each other caller (`INTERNAL_CALLER_TOKEN_INVENTORY_SERVICE`, `INTERNAL_CALLER_TOKEN_ORDER_SERVICE`), each with a `_PREVIOUS` accepted while rotating. The api reads `sessions/:userId/epoch` and `cutover/digest`; the inventory-service reads `sessions/:userId/epoch` only; the order-service reads `sessions/:userId/epoch` and `users/:id/summary`, the buyer's address for `order.paid`, and is the only caller of the summary. It is unthrottled, left out of the OpenAPI document, and answered with 404 by the gateway.

### Access tokens

Header `{ alg: "ES256", kid, typ: "JWT" }`, claims `sub`, `role`, `epoch`, `jti`, `iss` (`JWT_ISSUER`), `aud` (`JWT_AUDIENCE`), `iat`, `exp`. `@jcool/auth-verifier` checks the signature, then the denylist, then the epoch. ES256 is its only verification path: any other `alg` is refused before its signature is looked at.

### Refresh, logout and the CSRF token

`POST /auth/login` and `POST /auth/refresh` answer `{ accessToken, expiresIn, csrfToken }`. `csrfToken` is the value of the `csrf_token` cookie, repeated in the body because that cookie is `Path=/auth`: a page served from anywhere else cannot read it, so a browser client keeps this one in memory and sends it as the `x-csrf-token` header on `POST /auth/refresh` and `POST /auth/logout`. The cookie stays the comparison half, and the pair must match and carry a valid signature. Each login and refresh issues a new token.

`POST /auth/logout` is authorised by the refresh cookie and the CSRF pair, not by an access token, so a session can still be ended after its access token expired. It revokes the whole session (the token family) under the same per-user lock a rotation takes, so a refresh running at the same moment leaves no live successor. If an `Authorization: Bearer` header is sent and the token is a live one this service signed, its `jti` is denylisted as well; an expired or malformed one is ignored. It answers `204` for an unknown or already-ended session.

Refresh tokens rotate, and a retired token that comes back is judged by when it was rotated away. Within `REFRESH_REUSE_GRACE` (default 20 s) of that moment it is a replay, which is what two tabs or a client retrying a lost response look like: the request answers `401`, and nothing is revoked, no epoch is bumped, and no `token.reuse_detected` is recorded, so the session the winning request created keeps working. The window is measured from the rotation time stored in `refresh_tokens.revoked_at`, never from anything the client sends, and it applies only to a token that was rotated; one revoked by logout, by a session revoke or by an earlier reuse is never given it. A retired token replayed after the window is reuse: the whole family is revoked and the session epoch is bumped in one transaction, and the alert fires. `REFRESH_REUSE_GRACE=0s` restores strict detection. The trade-off is that a thief who replays a token within the window gets a `401` without the session being revoked, but still no new tokens.

`POST /auth/change-password` is limited per account (5 per 15 minutes) as well as per IP, so a stolen session cannot guess the current password from many addresses.

A password change and a password reset each commit as one transaction: the new hash, the epoch bump, the revoke of every refresh token, and the cancelling of every reset link the user still had. A reset also spends its own link there, so one that fails leaves the link usable. `POST /auth/logout-all` keeps reset links, since the password did not change.

## Published Language: Redis keys

Both keys live in the api's Redis and are read by every verifier. Their names and values are a contract; change them only with every reader.

| Key | Value | Written by | Meaning |
| --- | --- | --- | --- |
| `auth:denylist:{jti}` | `1`, with `PX` = the token's remaining life | logout | That access token is revoked. The key expires with the token. |
| `auth:epoch:{userId}` | Decimal integer, no expiry | every epoch bump, signup, the reconciler, the internal epoch route | Tokens carrying a lower `epoch` are revoked. |

`auth:epoch:*` only ever rises: every write is one Lua `SET`-if-greater, so a read-through fill racing a bump settles on the larger value. A bump updates Postgres first, then Redis, retrying three times; if Redis still fails, the request answers 5xx. Every `SESSION_EPOCH_RECONCILE_INTERVAL_MS` a reconciler re-publishes the epochs of users whose rows changed since its last pass, so a lost epoch write is repaired within one interval.

Nothing repairs `auth:denylist:*`. A failed write fails the logout with 5xx; a write Redis acknowledged and then lost (with AOF `everysec` a power loss can drop the last seconds; this service does not insist on `always`, those that publish events do) leaves that one access token valid until it expires, at most `JWT_ACCESS_TTL`. The refresh token is revoked in Postgres, independently of that write.

The service refuses to boot, and so does the api that reads these keys, unless Redis reports `maxmemory_policy:noeviction` and `aof_enabled:1`: an evicted or unpersisted key is a revoked session that comes back. With Redis unreachable it boots, and stays not ready until that check passes. See [RUNBOOK.md, "Redis durability"](../../RUNBOOK.md#redis-durability).

## Ids

Every id is a 63-bit integer minted by the id-service through the gateway's internal load balancer (`ID_SERVICE_URL`), with a `x-caller: user-service` header. There is no local generator in `src/`, and dependency-cruiser keeps it that way. The call has one overall timeout and a circuit breaker, and is not retried here: the gateway already retries across replicas. When no id can be minted, the request answers `503` and writes nothing. A refresh mints its successor id only after the presented token proved rotatable, so an expired, revoked or replayed token is refused without calling the id-service.

The columns are `bigint` and the JSON is a decimal string: 63 bits is more than a JSON number carries exactly, so `"id": "137465797020397179"` is a string on purpose and a client must not parse it as a number. `family_id`, which groups a login session and is the `:id` of `DELETE /auth/sessions/:id`, is minted there too. Only opaque tokens stay random: a token's `jti` and the secrets themselves.

The id layout version travels with the database rather than the environment: it is pinned in `identity_key_pin` and compared on every boot by `IdentityLayoutPinVerifier`. A build running a different layout refuses to boot instead of quietly minting ids the existing rows disagree with. The pin is written only when it is absent, `IDENTITY_PIN_BOOTSTRAP=true`, and `users` is empty. See [RUNBOOK.md](../../RUNBOOK.md#the-id-layout-is-permanent).

## Configuration

Besides the platform variables (`NODE_ENV`, `PORT`, `DATABASE_URL`, `DB_*`, `REDIS_URL`, `LOG_LEVEL`, `TRUST_PROXY`, `APP_PUBLIC_URL`, `CORS_ORIGINS`, `SWAGGER_ENABLED`, `SMTP_URL`, `MAIL_FROM`, `THROTTLE_*`, `RETENTION_*`, `METRICS_TOKEN`):

| Variable | Default | |
| --- | --- | --- |
| `IDENTITY_PIN_BOOTSTRAP` | `false` | `true` writes the layout pin when it is absent and `users` is empty. Off, the boot only compares. |
| `JWT_ES256_PRIVATE_KEYS` | required | `kid:pem[,kid:pem]`, P-256 only; `\n` escapes are accepted in the PEM. |
| `JWT_ES256_ACTIVE_KID` | required | The kid that signs. It must be in the list. |
| `JWT_ISSUER`, `JWT_AUDIENCE` | required | Stamped on every token and pinned by verifiers. |
| `JWT_ACCESS_TTL` | `5m` | How long a revoked-but-unexpired token stays usable. |
| `CSRF_SECRET` | required | Rotating it invalidates every CSRF cookie in circulation. |
| `REFRESH_TOKEN_TTL`, `EMAIL_VERIFICATION_TTL`, `PASSWORD_RESET_TTL`, `AUTH_REQUIRE_VERIFIED_EMAIL`, `ARGON2_*` | `7d`, `24h`, `1h`, `false`, argon2id defaults | |
| `REFRESH_REUSE_GRACE` | `20s` | How long after a refresh token was rotated away a replay of it is refused without revoking the session. `0s` turns it off. |
| `ID_SERVICE_URL` | required | The gateway's internal listener, never a replica. |
| `ID_SERVICE_TIMEOUT_MS` | `2000` | Covers the gateway's retries, not one attempt. |
| `INTERNAL_API_TOKEN` | required | At least 32 characters. |
| `INTERNAL_API_TOKEN_PREVIOUS` | unset | Also accepted, while callers move to a new token. |
| `INTERNAL_CALLER_TOKEN_ORDER_SERVICE`, `_PREVIOUS` | unset | The order-service's `USER_SERVICE_TOKEN`, at least 32 characters. |
| `SESSION_EPOCH_RECONCILE_ENABLED` | `true` | |
| `SESSION_EPOCH_RECONCILE_INTERVAL_MS` | `5000` | |
| `RETENTION_AUTH_TOKEN_GRACE_DAYS` | `7` | |
| `RETENTION_REFRESH_TOKEN_GRACE_DAYS` | `30` | At least 30: a revoked token that comes back is the reuse signal. |

Every duration (`JWT_ACCESS_TTL`, `REFRESH_TOKEN_TTL`, `EMAIL_VERIFICATION_TTL`, `PASSWORD_RESET_TTL`, `REFRESH_REUSE_GRACE`) is a number with a unit: `ms`, `s`, `m`, `h` or `d`. A bare `300` is refused at boot rather than read as milliseconds. The four TTLs must also be positive.

Key and token rotation: [RUNBOOK.md](../../RUNBOOK.md#rotate-the-es256-signing-key).

## Scripts

Run from the repo root (`pnpm <script>`), each reading `apps/user-service/.env`. The seeding ones mint ids in-process on the scripts' node id, not through the id-service. That node id is shared and not leased, so they take a Postgres advisory lock first and a second concurrent run fails loudly rather than minting beside the first. Under that lock each run also starts above the newest id already on that node in `users`, so a later run on a host whose clock is behind cannot replay an earlier run's ids.

| Script | |
| --- | --- |
| `db:seed:perf-user` | The verified load-test account; `--clean` removes it. Run before the api's `db:seed:perf`. |
| `seed:users:bulk` | Synthetic users for the register-uniqueness benchmark; `--clean` removes them. |
| `db:metrics:users` | Size, cache-hit and vacuum readings for `users`. |
| `users:set-role <email> <ADMIN\|CUSTOMER>` | Sets a user's role and, in the same statement, bumps their session epoch, then raises `auth:epoch:{userId}` in Redis (needs `DATABASE_URL` and `REDIS_URL`). The role rides in the access token, so without the bump a demoted admin keeps the old token for up to `JWT_ACCESS_TTL`. Refresh tokens are kept, and the next refresh carries the new role. `ADMIN` is refused for an email that was never verified; read [Change a user's role](../../RUNBOOK.md#change-a-users-role) before granting it. If Redis is unreachable the script exits non-zero after the database write, and the reconciler publishes the epoch within one interval. |

## Local

```bash
cp apps/user-service/.env.example apps/user-service/.env      # then fill a key pair
docker compose --profile user-service up -d --build user-service   # user-postgres, a one-shot migrate, the service
pnpm turbo watch dev --filter=@jcool/user-service              # or on the host, rebuilt and restarted on change (stop the container first)
curl -s http://127.0.0.1:3002/.well-known/jwks.json
pnpm --filter @jcool/user-service test                        # unit
pnpm --filter @jcool/user-service test:e2e                    # Postgres, Redis and Mailpit via Testcontainers
```

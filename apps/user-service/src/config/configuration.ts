// Env is already validated (env.validation.ts); the defaults for omitted vars live here.
import {
  appConfig,
  databaseConfig,
  mailConfig,
  observabilityConfig,
  parseIntOr,
  redisConfig,
  resilienceConfig,
  retentionConfig,
  throttleConfig,
} from '@jcool/platform/config';
import { acceptedTokens, callerTokensFromEnv } from '@jcool/platform/internal-api';

export const ARGON2_MAX_CONCURRENT_DEFAULT = 2;

export default () => ({
  ...appConfig(),
  ...observabilityConfig({ serviceName: 'jcool-user-service' }),
  ...databaseConfig(),
  ...redisConfig(),
  auth: {
    jwtAccessTtl: process.env.JWT_ACCESS_TTL ?? '5m',
    accessTokenSid: process.env.ACCESS_TOKEN_SID_ENABLED !== 'false',
    refreshTokenTtl: process.env.REFRESH_TOKEN_TTL ?? '7d',
    emailVerificationTtl: process.env.EMAIL_VERIFICATION_TTL ?? '24h',
    passwordResetTtl: process.env.PASSWORD_RESET_TTL ?? '1h',
    refreshReuseGrace: process.env.REFRESH_REUSE_GRACE ?? '20s',
    requireVerifiedEmail: process.env.AUTH_REQUIRE_VERIFIED_EMAIL === 'true',
    loginBackoffEnabled: process.env.LOGIN_BACKOFF_ENABLED !== 'false',
    csrfSecret: process.env.CSRF_SECRET,
    es256PrivateKeys: process.env.JWT_ES256_PRIVATE_KEYS,
    es256ActiveKid: process.env.JWT_ES256_ACTIVE_KID,
    issuer: process.env.JWT_ISSUER,
    audience: process.env.JWT_AUDIENCE,
  },
  identity: {
    pinBootstrap: process.env.IDENTITY_PIN_BOOTSTRAP === 'true',
  },
  idService: {
    url: process.env.ID_SERVICE_URL,
    // Covers the gateway's retries across replicas, not one attempt.
    timeoutMs: parseIntOr(process.env.ID_SERVICE_TIMEOUT_MS, 2_000),
  },
  internalApi: {
    callers: {
      // The api keeps the name it had before tokens were per caller.
      api: acceptedTokens(process.env.INTERNAL_API_TOKEN, process.env.INTERNAL_API_TOKEN_PREVIOUS),
      ...callerTokensFromEnv(['inventory-service', 'order-service']),
    },
  },
  sessionEpoch: {
    // Off only where a test drives the pass itself.
    reconcileEnabled: process.env.SESSION_EPOCH_RECONCILE_ENABLED !== 'false',
    reconcileIntervalMs: parseIntOr(process.env.SESSION_EPOCH_RECONCILE_INTERVAL_MS, 5_000),
  },
  ...mailConfig(),
  argon2: {
    // OWASP-minimum argon2id params (m=19 MiB, t=2, p=1).
    memoryCost: parseIntOr(process.env.ARGON2_MEMORY_COST, 19_456),
    timeCost: parseIntOr(process.env.ARGON2_TIME_COST, 2),
    parallelism: parseIntOr(process.env.ARGON2_PARALLELISM, 1),
    maxConcurrent: parseIntOr(process.env.ARGON2_MAX_CONCURRENT, ARGON2_MAX_CONCURRENT_DEFAULT),
    maxQueued: parseIntOr(process.env.ARGON2_MAX_QUEUED, 32),
  },
  ...throttleConfig(),
  retention: {
    ...retentionConfig().retention,
    authTokenGraceDays: parseIntOr(process.env.RETENTION_AUTH_TOKEN_GRACE_DAYS, 7),
    refreshTokenGraceDays: parseIntOr(process.env.RETENTION_REFRESH_TOKEN_GRACE_DAYS, 30),
  },
  ...resilienceConfig(),
});

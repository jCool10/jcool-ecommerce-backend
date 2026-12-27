import { type DynamicModule, Inject, Module, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
import { Pool } from 'pg';
import { createDbQueryCounterLogger } from '../observability';
import { toError } from '@jcool/kernel';
import { DisconnectOnQueryTimeoutClient } from './disconnect-on-query-timeout.client';
import { DRIZZLE, PG_POOL, type DrizzleDBOf, type DrizzleSchema } from './drizzle.tokens';
import { POOL_METRIC_PROVIDERS, bindPoolMetrics, unbindPoolMetrics } from './pool-metrics';

@Module({})
export class DrizzleModule implements OnModuleInit, OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  static forRoot<S extends DrizzleSchema>(options: { schema: S }): DynamicModule {
    return {
      module: DrizzleModule,
      global: true,
      providers: [
        {
          provide: PG_POOL,
          inject: [ConfigService, PinoLogger],
          useFactory: (config: ConfigService, logger: PinoLogger): Pool => {
            const pool = new Pool({
              connectionString: config.getOrThrow<string>('database.url'),
              // Bounded so a connection spike can't exhaust Postgres backends; a finite
              // connectionTimeoutMillis (pg defaults to 0 = wait forever) makes a saturated pool fail
              // fast instead of piling requests up.
              max: config.get<number>('database.poolMax'),
              connectionTimeoutMillis: config.get<number>('database.connectionTimeoutMs'),
              idleTimeoutMillis: config.get<number>('database.idleTimeoutMs'),
              statement_timeout: config.get<number>('database.statementTimeoutMs'),
              query_timeout: config.get<number>('database.queryTimeoutMs'),
              Client: DisconnectOnQueryTimeoutClient,
            });
            // Without an 'error' listener a dead idle client crashes the process;
            // log and let pg discard it (DB restart, failover, idle timeout).
            logger.setContext('DrizzleModule');
            pool.on('error', (err: Error) => {
              logger.error({ err: toError(err) }, 'unexpected idle pg client error');
            });
            // The pool stops listening to a client while it is checked out. Only a warning: the
            // caller's own query rejects and is reported there.
            pool.on('connect', (client) => {
              client.on('error', (err: Error) => {
                logger.warn({ err: toError(err) }, 'pg client connection lost');
              });
            });
            return pool;
          },
        },
        {
          provide: DRIZZLE,
          inject: [PG_POOL, ClsService],
          // The CLS-backed logger only tallies queries per request (no output) so the canonical log
          // line can report db.queries — e.g. to surface an N+1.
          useFactory: (pool: Pool, cls: ClsService): DrizzleDBOf<S> =>
            drizzle(pool, { schema: options.schema, logger: createDbQueryCounterLogger(cls) }),
        },
        ...POOL_METRIC_PROVIDERS,
      ],
      // The pool for what needs one connection throughout, like a session-level advisory lock.
      exports: [DRIZZLE, PG_POOL],
    };
  }

  onModuleInit(): void {
    bindPoolMetrics(this.pool);
  }

  // onApplicationShutdown (the last hook, after the HTTP server closed) rather than onModuleDestroy
  // (the first): the pool stays alive through the readiness-drain window and until in-flight
  // requests finish, otherwise late requests would 500 at the data layer mid-drain.
  async onApplicationShutdown(): Promise<void> {
    unbindPoolMetrics(this.pool);
    await this.pool.end();
  }
}

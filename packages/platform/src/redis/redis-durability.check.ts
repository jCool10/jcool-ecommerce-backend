import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ReplyError, type Redis } from 'ioredis';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import { ReadinessCheckRegistry } from '../health/readiness-check.registry';
import { RedisService } from './redis.service';

const READY_TIMEOUT_MS = 10_000;

const LOG_CONTEXT = 'RedisDurabilityCheck';

/**
 * `auth:denylist:*` and `auth:epoch:*` are revocation state: an evicted or un-persisted key is a
 * revoked token accepted again. Read through INFO, because managed Redis commonly disables CONFIG.
 *
 * A Redis that answers with the wrong settings refuses the boot. One that cannot be reached does not:
 * the service starts out of rotation and checks when Redis is back, or a restart during an outage
 * would use up the platform's retries and leave it dead after the outage ends.
 */
@Injectable()
export class RedisDurabilityCheck implements OnModuleInit, OnApplicationShutdown {
  protected readonly holdsEvents: boolean = false;
  private verified = false;
  private reportedProblem: string | null = null;

  constructor(
    private readonly redis: RedisService,
    private readonly readiness: ReadinessCheckRegistry,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  async onModuleInit(): Promise<void> {
    this.readiness.register({ name: 'redis-durability', check: () => this.assertVerified() });

    const client = this.redis.getClient();
    if (await becomesReady(client, READY_TIMEOUT_MS)) {
      const problem = await this.verify();
      if (problem) throw new Error(problem);
    }
    if (!this.verified) {
      this.logger.warn('redis durability not verified at boot; not ready until it is');
    }
    client.on('ready', this.onReconnect);
  }

  onApplicationShutdown(): void {
    this.redis.getClient().off('ready', this.onReconnect);
  }

  // The Redis behind a new connection may be a restarted or replaced one.
  private readonly onReconnect = (): void => {
    this.verified = false;
    void this.verify();
  };

  // Asks again itself while unverified: settings fixed on a live Redis cause no reconnect. The reason
  // stays in the log, since the readiness body is public.
  private async assertVerified(): Promise<void> {
    if (this.verified) return;
    if (await this.verify()) throw new Error('redis would lose state it holds');
    if (!this.verified) throw new Error('redis durability not verified');
  }

  /** The problem found, if any. Settings that cannot be read find none and verify nothing. */
  private async verify(): Promise<string | null> {
    let info: string;
    let fsync: string | null = null;
    try {
      info = await this.redis.getClient().info();
      if (this.holdsEvents) fsync = await this.readFsyncPolicy();
    } catch (error) {
      this.logger.debug({ err: toError(error) }, 'redis durability check could not read the settings');
      return null;
    }

    const problem = problemIn(info, fsync);
    this.verified = problem === null;
    if (problem === null) {
      this.logger.info({ appendfsync: fsync ?? undefined }, 'redis durability verified: noeviction, appendonly');
    } else if (problem !== this.reportedProblem) {
      this.logger.error(problem);
    }
    this.reportedProblem = problem;
    return problem;
  }

  /** Null when Redis refuses to say: only CONFIG reports it, and managed Redis often disables that. */
  private async readFsyncPolicy(): Promise<string | null> {
    try {
      const [, policy] = await this.redis.getClient().config('GET', 'appendfsync');
      return policy ?? null;
    } catch (error) {
      if (!(error instanceof ReplyError)) throw error;
      this.logger.warn(
        { err: toError(error) },
        'redis does not let this service read appendfsync; unless it is always, a power loss can lose events. See RUNBOOK.md, "Redis durability".',
      );
      return null;
    }
  }
}

/**
 * For a service with an outbox: its relay marks a row published once Redis has answered, so a job Redis
 * has not yet written to disk is lost with the machine, and nothing publishes it again.
 */
@Injectable()
export class RedisEventDurabilityCheck extends RedisDurabilityCheck {
  protected override readonly holdsEvents = true;
}

function problemIn(info: string, fsync: string | null): string | null {
  const policy = infoField(info, 'maxmemory_policy');
  const problems: string[] = [];
  if (policy !== 'noeviction') problems.push(`maxmemory-policy is ${policy ?? 'unreported'}, not noeviction`);
  if (infoField(info, 'aof_enabled') !== '1') problems.push('appendonly is off');
  if (fsync !== null && fsync !== 'always') problems.push(`appendfsync is ${fsync}, not always`);
  if (problems.length === 0) return null;
  return `Redis would lose state it holds: ${problems.join('; ')}. See RUNBOOK.md, "Redis durability".`;
}

// The platform client rejects commands while disconnected rather than queueing them.
function becomesReady(client: Redis, timeoutMs: number): Promise<boolean> {
  if (client.status === 'ready') return Promise.resolve(true);
  return new Promise((resolve) => {
    const onReady = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      client.off('ready', onReady);
      resolve(false);
    }, timeoutMs);
    client.once('ready', onReady);
  });
}

function infoField(info: string, name: string): string | undefined {
  return new RegExp(`^${name}:(.*)$`, 'm').exec(info)?.[1]?.trim();
}

import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { ClsService } from 'nestjs-cls';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import type { ConsumeResult } from '@jcool/metrics-port';
import { SHUTDOWN_STEP_ORDER, ShutdownService } from '@jcool/platform/health';
import { runInJobContext } from '@jcool/platform/observability';
import { MESSAGING_CONSUMERS } from '../messaging.tokens';
import { DeadLetterRouter } from './dead-letter';
import type { DomainEventJob } from './domain-event.job';
import { DomainEventProcessor } from './domain-event.processor';
import { createQueueConnection } from './queue-connection';
import type { Consumers } from './queue-definition';
import { cappedBackoffMs } from './queue-options';

const LOG_CONTEXT = 'DomainEventsWorker';
// Per wait, and there are two: long enough for a job that is merely slow, short enough that the
// whole drain still fits Railway's draining window when Redis is dead.
const CLOSE_TIMEOUT_MS = 5_000;
// A healthy Redis answers QUIT in milliseconds.
const QUIT_TIMEOUT_MS = 1_000;

interface RunningWorker {
  queue: string;
  worker: Worker<DomainEventJob, ConsumeResult>;
  // BullMQ's 'failed' listener is synchronous, so routing to the dead-letter queue outlives the
  // event that triggered it. Tracked because shutdown has to wait for it: worker.close() knows
  // nothing about these, and the queue underneath them is closed moments later.
  pendingRoutes: Set<Promise<void>>;
}

/**
 * Holds no logic of its own on purpose: everything worth asserting lives in the processor, which a
 * test can drive one delivery at a time without a running queue.
 */
@Injectable()
export class DomainEventsWorker implements OnModuleInit {
  private readonly running: RunningWorker[] = [];
  private queueConnection: Redis | null = null;

  private readonly enabled: boolean;
  private readonly concurrency: ReadonlyMap<string, number>;
  private readonly prefix: string;
  private readonly redisUrl: string;
  private readonly backoffMs: number;
  private readonly orderPaidBackoffCapMs: number;

  constructor(
    private readonly domainEventProcessor: DomainEventProcessor,
    private readonly deadLetterRouter: DeadLetterRouter,
    @Inject(MESSAGING_CONSUMERS) private readonly consumers: Consumers,
    config: ConfigService,
    private readonly cls: ClsService,
    private readonly shutdown: ShutdownService,
    private readonly logger: PinoLogger,
  ) {
    this.enabled = config.get<boolean>('queue.workerEnabled') === true;
    this.concurrency = new Map(
      [...consumers.values()].map(({ definition }) => [
        definition.name,
        config.getOrThrow<number>(definition.concurrencyKey ?? 'queue.workerConcurrency'),
      ]),
    );
    this.prefix = config.getOrThrow<string>('queue.prefix');
    this.redisUrl = config.getOrThrow<string>('redis.url');
    this.backoffMs = config.getOrThrow<number>('queue.consumerBackoffMs');
    this.orderPaidBackoffCapMs = config.getOrThrow<number>('queue.orderPaidBackoffCapMs');
    logger.setContext(LOG_CONTEXT);
  }

  onModuleInit(): void {
    if (this.consumers.size === 0) return;
    if (!this.enabled) {
      this.logger.info('queue workers disabled');
      return;
    }

    // Its own connection, deliberately without the producer's command timeout: a worker parks on a
    // blocking read for the whole poll, so timing that wait out would cut off the design, not a hang.
    // Every queue's worker shares it; BullMQ duplicates it for each blocking client anyway.
    this.queueConnection = createQueueConnection(this.redisUrl, this.logger);
    for (const queue of this.consumers.keys()) this.running.push(this.start(queue, this.queueConnection));

    // A step rather than a lifecycle hook: steps run before every onApplicationShutdown, where the pg
    // pool drains.
    this.shutdown.registerStep({
      name: 'queue-workers',
      order: SHUTDOWN_STEP_ORDER.CLOSE_QUEUE_WORKER,
      run: () => this.close(),
    });

    this.logger.info({ concurrency: Object.fromEntries(this.concurrency) }, 'queue workers started');
  }

  private start(queue: string, connection: Redis): RunningWorker {
    const pendingRoutes = new Set<Promise<void>>();
    // One correlation context per delivery, not per worker: at concurrency > 1 several jobs are in
    // flight and without a scope each their lines interleave.
    const worker = new Worker<DomainEventJob, ConsumeResult>(
      queue,
      (job) =>
        runInJobContext(this.cls, `${queue}:${job.name}`, () => this.domainEventProcessor.process(job.data, queue)),
      {
        connection,
        prefix: this.prefix,
        concurrency: this.concurrency.get(queue),
        // BullMQ consults this only for a type it has no built-in for: the long ladder.
        settings: {
          backoffStrategy: (attemptsMade: number) =>
            cappedBackoffMs(attemptsMade, this.backoffMs, this.orderPaidBackoffCapMs),
        },
      },
    );

    // An 'error' event with no listener is fatal to the process, and a dropped connection emits one.
    worker.on('error', (error: Error) => {
      this.logger.error({ err: error, queue }, 'queue worker error');
    });

    // The listener signature is synchronous, so the route is started rather than awaited; the
    // .catch() keeps a bug inside it from surfacing as an unhandled rejection that kills the process.
    worker.on('failed', (job, error: Error) => {
      if (!job) {
        // No job means BullMQ could not load it — nothing to route, and nothing to identify it by.
        this.logger.error({ err: error, queue }, 'domain event consume failed');
        return;
      }
      const route = this.deadLetterRouter
        .route(queue, job, error)
        .catch((caught: unknown) => {
          this.logger.error({ err: toError(caught), queue }, 'dead-letter routing threw');
        })
        .finally(() => pendingRoutes.delete(route));
      pendingRoutes.add(route);
    });

    return { queue, worker, pendingRoutes };
  }

  private async close(): Promise<void> {
    // In parallel: in series every stuck worker would add its own two waits to the drain.
    await Promise.all(this.running.map((running) => this.closeOne(running)));

    if (!this.queueConnection) return;
    // quit() rejects outright when Redis is already gone, and waits behind the offline queue while it
    // reconnects; either way the connection is torn down instead.
    const quit = this.queueConnection.quit().then(
      () => true,
      () => false,
    );
    if (!(await Promise.race([quit, timeout(QUIT_TIMEOUT_MS).then(() => false)]))) {
      this.queueConnection.disconnect();
    }
  }

  private async closeOne({ queue, worker, pendingRoutes }: RunningWorker): Promise<void> {
    // Waits for in-flight jobs so a claim never commits into a pool that has already closed. Bounded,
    // because a Redis that is gone would hang shutdown — and losing an in-flight consume costs
    // nothing, since an unapplied event leaves an unclaimed inbox row.
    try {
      await Promise.race([worker.close(), timeout(CLOSE_TIMEOUT_MS)]);
    } catch (error: unknown) {
      this.logger.error({ err: toError(error), queue }, 'failed to close queue worker');
    }

    // After the close, because the last job to fail raises 'failed' during it. Returning early here
    // would close the dead-letter queue out from under a move still in flight.
    await Promise.race([Promise.allSettled(pendingRoutes), timeout(CLOSE_TIMEOUT_MS)]);
  }
}

// A pending drain must not hold the process open once the close it was racing has finished.
const timeout = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref());

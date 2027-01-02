import type { INestApplication } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ORDER_EVENTS_CONSUMER,
  ORDER_EVENTS_DLQ,
  ORDER_EVENTS_QUEUE,
} from '@jcool/internal-contracts/queues/order-events';
import {
  type DeadLetterJob,
  type DomainEventJob,
  DomainEventProcessor,
  PermanentError,
  jobIdFor,
  queueToken,
  replayDeadLetters,
} from '@jcool/messaging';
import type { DrizzleDB } from '../../src/database';
import * as schema from '../../src/database/schema';
import { OrderEventsDispatcher } from '../../src/shared/messaging/order-events.handlers';
import {
  closeAppAfterAll,
  createTestAppWithPool,
  obliterateQueueBeforeEach,
  resetDatabaseBeforeEach,
} from '../setup/harness';
import { spyOnEffect } from '../setup/dispatcher-effect.helper';
import { testId } from '@jcool/testing/entity-ids';
import { E2E_METRICS_TOKEN, metricsAuthHeader } from '../setup/metrics.helper';

const ATTEMPTS = 3;
// Collapsed from the shipped 1s so a whole budget elapses inside a test: 100ms, then 200ms.
const BACKOFF_MS = '100';

const MESSAGE_IDS = [testId(), testId(), testId()];
const messageId = (n: number) => MESSAGE_IDS[n];
const ORDER_ID = testId();

// A real BullMQ worker; assertions read where the message ended up.
describe('Retry, backoff and dead-letter queue (integration, real Postgres + Redis)', () => {
  let app: INestApplication;
  let processor: DomainEventProcessor;
  let dispatcher: OrderEventsDispatcher;
  let queue: Queue;
  let dlq: Queue;
  let db: DrizzleDB;
  let pool: Pool;

  const job = (overrides: Partial<DomainEventJob> = {}): DomainEventJob => ({
    outboxId: messageId(1),
    aggregateType: 'Order',
    aggregateId: ORDER_ID,
    eventType: 'order.placed',
    payload: { orderId: ORDER_ID, totalAmountMinor: 150_000 },
    // Relative: a fixed date would drift past the replay guard's inbox horizon.
    occurredAt: new Date().toISOString(),
    traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
    ...overrides,
  });

  const inboxRows = () => db.select().from(schema.inbox);
  const deadLetters = (from = dlq) => from.getJobs(['waiting', 'prioritized']) as Promise<Job<DeadLetterJob>[]>;

  const inboxLookup = async (id: string): Promise<Date | null> => {
    const [row] = await db
      .select({ processedAt: schema.inbox.processedAt })
      .from(schema.inbox)
      .where(and(eq(schema.inbox.consumer, ORDER_EVENTS_CONSUMER), eq(schema.inbox.messageId, id)))
      .limit(1);
    return row?.processedAt ?? null;
  };

  // None of these events retries on a ladder of its own.
  const replayGuards = { inboxLookup, inboxRetentionMs: 30 * 86_400_000, jobOptionsFor: () => ({}) };

  const publish = (data: DomainEventJob, to = queue) =>
    to.add(data.eventType, data, { jobId: jobIdFor(data.outboxId) });

  const waitForDeadLetter = async (count = 1, from = dlq): Promise<Job<DeadLetterJob>[]> => {
    let jobs: Job<DeadLetterJob>[] = [];
    await vi.waitFor(
      async () => {
        jobs = await deadLetters(from);
        expect(jobs).toHaveLength(count);
      },
      { timeout: 15_000, interval: 50 },
    );
    return jobs;
  };

  beforeAll(async () => {
    ({ app, pool, db } = await createTestAppWithPool({
      METRICS_TOKEN: E2E_METRICS_TOKEN,
      QUEUE_WORKER_ENABLED: 'true',
      QUEUE_CONSUMER_ATTEMPTS: String(ATTEMPTS),
      QUEUE_CONSUMER_BACKOFF_MS: BACKOFF_MS,
    }));
    processor = app.get(DomainEventProcessor);
    dispatcher = app.get(OrderEventsDispatcher);
    queue = app.get<Queue>(queueToken(ORDER_EVENTS_QUEUE));
    dlq = app.get<Queue>(queueToken(ORDER_EVENTS_DLQ));
  });
  closeAppAfterAll(() => app);
  resetDatabaseBeforeEach(() => pool);
  obliterateQueueBeforeEach(() => [queue, dlq]);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('retries a transient failure to the end of the budget, then dead-letters it', async () => {
    const effect = spyOnEffect(dispatcher).mockRejectedValue(new Error('database unavailable'));
    const original = job();

    await publish(original);

    const [dead] = await waitForDeadLetter();
    expect(effect).toHaveBeenCalledTimes(ATTEMPTS);
    expect(dead.id).toBe(jobIdFor(original.outboxId));
    expect(dead.data).toMatchObject({
      outboxId: original.outboxId,
      aggregateType: 'Order',
      aggregateId: original.aggregateId,
      eventType: 'order.placed',
      payload: original.payload,
      traceparent: original.traceparent,
      attemptsMade: ATTEMPTS,
      failedReason: 'database unavailable',
    });
    expect(dead.data.failedAt).toEqual(expect.any(String));
    expect(await inboxRows()).toHaveLength(0);
  });

  it('lets a healthy message through while a poisoned one is still being retried', async () => {
    const effect = spyOnEffect(dispatcher).mockImplementation((delivered) =>
      delivered.outboxId === messageId(1) ? Promise.reject(new Error('poison')) : Promise.resolve(),
    );

    await publish(job());
    await publish(job({ outboxId: messageId(2) }));

    await vi.waitFor(async () => expect(await inboxRows()).toHaveLength(1), { timeout: 15_000, interval: 50 });
    expect((await inboxRows())[0].messageId).toBe(messageId(2));

    await waitForDeadLetter();
    expect(effect).toHaveBeenCalledTimes(ATTEMPTS + 1);
  });

  it('stops retrying a failure no redelivery could fix and dead-letters it immediately', async () => {
    const effect = spyOnEffect(dispatcher).mockRejectedValue(new PermanentError('payload has no order id'));

    await publish(job());

    const [dead] = await waitForDeadLetter();
    expect(effect).toHaveBeenCalledTimes(1);
    expect(dead.data.attemptsMade).toBe(1);
  });

  it('dead-letters an unregistered event type on the first attempt', async () => {
    await publish(job({ eventType: 'payment.refunded' }));

    const [dead] = await waitForDeadLetter();
    expect(dead.data.failedReason).toMatch(/No handler registered/);
    expect(dead.data.attemptsMade).toBe(1);
  });

  // Another service writes it now; a payload off its contract is identical on every redelivery.
  it('dead-letters a payment.authorized whose payload is off the contract on the first attempt', async () => {
    await publish(job({ aggregateType: 'Payment', eventType: 'payment.authorized', payload: { orderId: ORDER_ID } }));

    const [dead] = await waitForDeadLetter();
    expect(dead.data.failedReason).toMatch(/Unusable payment.authorized/);
    expect(dead.data.attemptsMade).toBe(1);
  });

  it('replays a message once the handler is fixed and clears the dead letter', async () => {
    const effect = spyOnEffect(dispatcher).mockRejectedValue(new PermanentError('bug in the handler'));
    await publish(job());
    await waitForDeadLetter();

    effect.mockRestore();
    const summary = await replayDeadLetters(queue, dlq, { ...replayGuards, dryRun: false });

    expect(summary).toMatchObject({ replayed: 1, skipped: 0 });
    await vi.waitFor(async () => expect(await inboxRows()).toHaveLength(1), { timeout: 15_000, interval: 50 });
    expect(await deadLetters()).toHaveLength(0);
  });

  // Dead-lettered and claimed: what a crash between the effect's commit and the ack leaves.
  it('refuses to replay a message the inbox says was already applied, even forced', async () => {
    spyOnEffect(dispatcher).mockRejectedValue(new PermanentError('bug in the handler'));
    await publish(job());
    await waitForDeadLetter();
    vi.restoreAllMocks();
    await expect(processor.process(job(), ORDER_EVENTS_QUEUE)).resolves.toBe('processed');

    const effect = spyOnEffect(dispatcher);
    const summary = await replayDeadLetters(queue, dlq, { ...replayGuards, dryRun: false, force: true });

    expect(summary).toMatchObject({ replayed: 0, skipped: 1 });
    expect(summary.outcomes[0].detail).toContain('already applied');
    expect(effect).not.toHaveBeenCalled();
    expect(await deadLetters()).toHaveLength(1);
    expect(await inboxRows()).toHaveLength(1);
  });

  // Past the horizon a swept claim and a claim that never existed look the same.
  it('refuses a replay older than the inbox horizon unless forced', async () => {
    spyOnEffect(dispatcher).mockRejectedValue(new PermanentError('bug in the handler'));
    await publish(job());
    await waitForDeadLetter();
    vi.restoreAllMocks();

    const aged = { ...replayGuards, inboxRetentionMs: 0, dryRun: false };
    const refused = await replayDeadLetters(queue, dlq, aged);

    expect(refused).toMatchObject({ replayed: 0, skipped: 1 });
    expect(refused.outcomes[0].detail).toContain('older than');
    expect(await deadLetters()).toHaveLength(1);
    expect(await inboxRows()).toHaveLength(0);

    const forced = await replayDeadLetters(queue, dlq, { ...aged, force: true });

    expect(forced).toMatchObject({ replayed: 1, skipped: 0 });
    await vi.waitFor(async () => expect(await inboxRows()).toHaveLength(1), { timeout: 15_000, interval: 50 });
  });

  it('changes nothing on a dry run', async () => {
    spyOnEffect(dispatcher).mockRejectedValue(new PermanentError('nope'));
    await publish(job());
    await waitForDeadLetter();

    const summary = await replayDeadLetters(queue, dlq, replayGuards);

    expect(summary).toMatchObject({ replayed: 0, skipped: 1 });
    expect(await deadLetters()).toHaveLength(1);
  });

  it('applies the effect once when a transient failure clears mid-budget', async () => {
    const effect = spyOnEffect(dispatcher)
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValue(undefined);

    await publish(job());

    await vi.waitFor(async () => expect(await inboxRows()).toHaveLength(1), { timeout: 15_000, interval: 50 });
    expect(effect).toHaveBeenCalledTimes(2);
    expect(await deadLetters()).toHaveLength(0);
  });

  it('reports retries and dead letters on /metrics', async () => {
    spyOnEffect(dispatcher).mockRejectedValue(new Error('database unavailable'));

    await publish(job());
    await waitForDeadLetter();

    const { text } = await request(app.getHttpServer()).get('/metrics').set(metricsAuthHeader()).expect(200);

    expect(text).toContain('messaging_consume_retries_total{event_type="order.placed"}');
    expect(text).toContain('messaging_dlq_total{event_type="order.placed",reason="attempts_exhausted"}');
  });

  // The entrypoint an operator runs, against this worker's Redis and database: the env createTestApp left.
  describe('replay-dlq entrypoint', () => {
    async function runReplayCli(...args: string[]): Promise<{ out: string; exitCode: typeof process.exitCode }> {
      const argv = process.argv;
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      process.argv = [argv[0], 'replay-dlq.cli.js', ...args];
      vi.resetModules();
      try {
        // It runs on import and settles on its own; the summary line or the error is its last word.
        // Extensioned: `import()` resolves in ESM mode under nodenext.
        await import('../../src/shared/messaging/replay-dlq.cli.js');
        const printed = () => [...log.mock.calls, ...error.mock.calls].map((call) => String(call[0])).join('\n');
        await vi.waitFor(() => expect(printed()).toMatch(/replayed: \d+ {3}skipped: \d+|--queue must be/), {
          timeout: 10_000,
          interval: 50,
        });
        return { out: printed(), exitCode: process.exitCode };
      } finally {
        process.argv = argv;
        process.exitCode = undefined;
      }
    }

    it('refuses a message the inbox already holds a claim for, even applied and forced', async () => {
      spyOnEffect(dispatcher).mockRejectedValue(new PermanentError('bug in the handler'));
      await publish(job());
      await waitForDeadLetter();
      vi.restoreAllMocks();
      await expect(processor.process(job(), ORDER_EVENTS_QUEUE)).resolves.toBe('processed');

      const { out, exitCode } = await runReplayCli('--queue', ORDER_EVENTS_QUEUE, '--apply', '--force');

      expect(exitCode).toBeUndefined();
      expect(out).toContain('already applied');
      expect(out).toContain('replayed: 0   skipped: 1');
      expect(await deadLetters()).toHaveLength(1);
      expect(await inboxRows()).toHaveLength(1);
    });

    it('exits non-zero for api-events, whose inbox is not in this database', async () => {
      const { out, exitCode } = await runReplayCli('--queue', 'api-events', '--apply');

      expect(exitCode).toBe(1);
      expect(out).toContain('--queue must be one of: order-events, checkout-intake (got "api-events")');
    });
  });
});

import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { closeAppAfterAll, createTestAppWithPool } from '../setup/harness';
import { TemporalCable } from '../setup/temporal-cable';
import { temporalTaskQueueForCurrentSpec } from '../setup/temporal-task-queue';

describe('Readiness while Temporal goes away and comes back (integration)', () => {
  let app: INestApplication;
  let cable: TemporalCable;

  beforeAll(async () => {
    cable = await TemporalCable.to(inject('TEMPORAL_ADDRESS'));
    ({ app } = await createTestAppWithPool({
      TEMPORAL_ADDRESS: cable.address,
      TEMPORAL_TASK_QUEUE: temporalTaskQueueForCurrentSpec('cable'),
      TEMPORAL_WORKER_SHUTDOWN_GRACE_MS: '500',
      TEMPORAL_WORKER_SHUTDOWN_FORCE_MS: '500',
    }));
  });
  closeAppAfterAll(() => app);
  afterAll(() => cable.pull());

  const ready = () => request(app.getHttpServer()).get('/health/ready');
  const untilReady = (status: number, timeout: number) =>
    vi.waitFor(async () => expect((await ready()).status).toBe(status), { timeout, interval: 250 });

  it('drops out of rotation without Temporal, stays alive, and comes back once it answers again', async () => {
    await untilReady(200, 30_000);

    await cable.pull();

    await untilReady(503, 10_000);
    expect((await ready()).body.error.temporal).toEqual({ status: 'down', message: 'temporal unreachable' });
    await request(app.getHttpServer()).get('/health/live').expect(200);

    await cable.plug();

    // gRPC reconnects on a backoff and the worker supervisor on its own, so recovery takes a few probes.
    await untilReady(200, 45_000);
    expect((await ready()).body.details.temporal).toEqual({ status: 'up' });
  }, 90_000);
});

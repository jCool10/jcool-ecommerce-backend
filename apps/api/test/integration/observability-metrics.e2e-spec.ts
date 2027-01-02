import { resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { referencedMetricNames } from '@jcool/testing/referenced-metric-names';
import { E2E_METRICS_TOKEN, metricsAuthHeader } from '../setup/metrics.helper';
import { createTestApp } from '../setup/test-app.factory';

const INFRA = resolve(__dirname, '../../../../infra');
// Scraped from Prometheus itself, Loki and the Postgres and Redis exporters, not from the api.
const NOT_THE_API = /^(up|loki_\w+|pg_\w+|redis_\w+)$/;
// Recorded only by the order-service or a participant, each checking them on its own /metrics.
const OWNED_ELSEWHERE = new Set<string>([
  'payment_authorized_uncaptured_oldest_seconds',
  'payment_disputes_awaiting_response',
  'payment_refund_owed_oldest_seconds',
  'payment_refund_pending_oldest_seconds',
  'orders_created_total',
  'order_value_minor',
  'checkout_admission_refused_total',
  'checkout_intake_queued',
  'checkout_intake_oldest_seconds',
  'checkout_intake_processing_oldest_seconds',
  'checkout_saga_overdue',
  'checkout_saga_closed_abnormally',
  'checkout_saga_task_queue_pollers',
  'checkout_saga_task_queue_backlog_age_seconds',
  'checkout_saga_engine_up',
  'checkout_invariant_violations',
  'checkout_invariant_check_total',
  'order_refunding_oldest_seconds',
  'order_overdue_oldest_seconds',
  'collector_last_success_timestamp_seconds',
  'saga_step_total',
  'saga_compensation_total',
]);

describe('Metrics endpoint (integration)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.METRICS_TOKEN = E2E_METRICS_TOKEN;
    app = await createTestApp();
  });

  // Clears the token so the next file in this worker boots with /metrics unguarded.
  afterAll(async () => {
    delete process.env.METRICS_TOKEN;
    await app.close();
  });

  it('answers 404 without the bearer token or with a wrong one', async () => {
    await request(app.getHttpServer()).get('/metrics').expect(404);
    await request(app.getHttpServer()).get('/metrics').set('Authorization', 'Bearer wrong').expect(404);
  });

  it('describes every api metric the alert rules and dashboards query', async () => {
    const referenced = referencedMetricNames(INFRA).filter(
      (name) => !NOT_THE_API.test(name) && !OWNED_ELSEWHERE.has(name),
    );

    const res = await request(app.getHttpServer()).get('/metrics').set(metricsAuthHeader()).expect(200);

    const described = new Set([...res.text.matchAll(/^# HELP (\S+)/gm)].map((match) => match[1]));
    expect(referenced).toContain('http_requests_total');
    expect(referenced.filter((name) => !described.has(name))).toEqual([]);
  });

  it('labels the RED metric with the route template, never the concrete id', async () => {
    const rawId = 'zzz-cardinality-probe-9f1c';
    await request(app.getHttpServer()).get(`/products/${rawId}`);

    const res = await request(app.getHttpServer()).get('/metrics').set(metricsAuthHeader()).expect(200);

    expect(res.text).toContain('route="/products/:idOrSlug"');
    expect(res.text).not.toContain(rawId);
  });

  it('records the real success status on the request counter', async () => {
    await request(app.getHttpServer()).get('/products').expect(200);

    const res = await request(app.getHttpServer()).get('/metrics').set(metricsAuthHeader()).expect(200);

    expect(res.text).toMatch(/http_requests_total\{[^}]*route="\/products"[^}]*status_code="200"/);
  });
});

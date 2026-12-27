import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PinoLogger } from 'nestjs-pino';
import { register } from 'prom-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DRIZZLE } from '../../database/drizzle.tokens';
import { COLLECTOR_LAST_SUCCESS_TIMESTAMP_SECONDS, databaseGaugeProviders } from './database-gauge';

const NOW = new Date('2026-12-27T10:00:00.000Z');
const NOW_SEC = NOW.getTime() / 1000;

const readA = vi.fn<(db: string) => Promise<number>>();
const readB = vi.fn<(db: string) => Promise<number>>();
const GAUGE_A = databaseGaugeProviders<string>({ name: 'test_a_seconds', help: 'a', collector: 'a', read: readA });
const GAUGE_B = databaseGaugeProviders<string>({ name: 'test_b_seconds', help: 'b', collector: 'b', read: readB });

type Series = Record<string, number>;

async function scrape(): Promise<{ a: number[]; b: number[]; lastSuccess: Series }> {
  const metrics = await register.getMetricsAsJSON();
  const values = (name: string) => metrics.find((metric) => metric.name === name)?.values ?? [];
  return {
    a: values('test_a_seconds').map(({ value }) => value),
    b: values('test_b_seconds').map(({ value }) => value),
    lastSuccess: Object.fromEntries(
      values(COLLECTOR_LAST_SUCCESS_TIMESTAMP_SECONDS).map(({ labels, value }) => [String(labels.collector), value]),
    ),
  };
}

describe('databaseGaugeProviders', () => {
  const apps: INestApplicationContext[] = [];

  async function boot(db = 'db', warn = vi.fn()) {
    const app = await Test.createTestingModule({
      providers: [
        ...GAUGE_A,
        ...GAUGE_B,
        { provide: DRIZZLE, useValue: db },
        { provide: PinoLogger, useValue: { warn, setContext: vi.fn() } },
      ],
    }).compile();
    await app.init();
    apps.push(app);
    return { app, warn };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
    readA.mockReset().mockResolvedValue(1);
    readB.mockReset().mockResolvedValue(2);
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    vi.useRealTimers();
  });

  it('reports each value with the time it was read, from one query per scrape', async () => {
    await boot();

    await expect(scrape()).resolves.toEqual({ a: [1], b: [2], lastSuccess: { a: NOW_SEC, b: NOW_SEC } });
    expect(readA).toHaveBeenCalledExactlyOnceWith('db');
  });

  // A bare gauge starts at 0, which would read as healthy from a process that never reached its database.
  it('reports no series until the first read succeeds', async () => {
    readA.mockRejectedValue(new Error('connection refused'));
    await boot();

    await expect(scrape()).resolves.toEqual({ a: [], b: [2], lastSuccess: { b: NOW_SEC } });

    readA.mockResolvedValue(7);
    await expect(scrape()).resolves.toMatchObject({ a: [7], lastSuccess: { a: NOW_SEC } });
  });

  it('holds the value and its time while reads fail, warning at most once a minute', async () => {
    const { warn } = await boot();
    await scrape();
    readA.mockRejectedValue(new Error('connection refused'));

    vi.setSystemTime(NOW.getTime() + 15_000);
    await expect(scrape()).resolves.toEqual({
      a: [1],
      b: [2],
      lastSuccess: { a: NOW_SEC, b: NOW_SEC + 15 },
    });
    await scrape();
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ collector: 'a' }), expect.any(String));

    vi.setSystemTime(NOW.getTime() + 75_000);
    await scrape();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('gives up on a hung query after 2s without opening another', async () => {
    let release: (value: number) => void = () => undefined;
    await boot();
    await scrape();
    readA.mockImplementation(() => new Promise((resolve) => (release = resolve)));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reading = scrape();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(reading).resolves.toMatchObject({ a: [1], lastSuccess: { a: NOW_SEC } });
    }
    expect(readA).toHaveBeenCalledTimes(2);

    release(5);
    await vi.advanceTimersByTimeAsync(0);
    readA.mockResolvedValue(6);
    await expect(scrape()).resolves.toMatchObject({ a: [6] });
    expect(readA).toHaveBeenCalledTimes(3);
  });

  it('never reports a number the query did not produce', async () => {
    readA.mockResolvedValue(Number.NaN);
    await boot();

    await expect(scrape()).resolves.toMatchObject({ a: [], lastSuccess: { b: NOW_SEC } });
  });

  it('withdraws every series once the app that bound it has closed', async () => {
    const { app } = await boot();
    await scrape();

    await app.close();

    await expect(scrape()).resolves.toEqual({ a: [], b: [], lastSuccess: {} });
  });

  it('does not lend a new app the value an earlier one read', async () => {
    await boot('old');
    await scrape();
    readA.mockRejectedValue(new Error('connection refused'));

    await boot('new');

    await expect(scrape()).resolves.toMatchObject({ a: [], lastSuccess: { b: NOW_SEC } });
  });
});

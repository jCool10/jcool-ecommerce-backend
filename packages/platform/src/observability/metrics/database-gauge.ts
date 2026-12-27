import type { OnModuleDestroy, OnModuleInit, Provider } from '@nestjs/common';
import { makeGaugeProvider } from '@willsoto/nestjs-prometheus';
import { PinoLogger } from 'nestjs-pino';
import type { Gauge } from 'prom-client';
import { toError } from '@jcool/kernel';
import { DRIZZLE } from '../../database/drizzle.tokens';
import { createCollectorBinding, type CollectorBinding } from './collector-binding';

const LOG_CONTEXT = 'DatabaseGauge';

export const COLLECTOR_LAST_SUCCESS_TIMESTAMP_SECONDS = 'collector_last_success_timestamp_seconds';

// A query stuck behind a lock must not hang /metrics.
const SCRAPE_TIMEOUT_MS = 2_000;
const WARN_EVERY_MS = 60_000;

export interface DatabaseGaugeOptions<TDb> {
  name: string;
  help: string;
  /** Names the gauge on `collector_last_success_timestamp_seconds` and in the logs. */
  collector: string;
  read: (db: TDb) => Promise<number>;
}

interface Reading {
  value: number;
  readAtSec: number;
}

class DatabaseGaugeSource<TDb> implements OnModuleInit, OnModuleDestroy {
  private last: Reading | null = null;
  private lastWarnAt = -Infinity;
  /** One scrape's read, shared by the gauge and the timestamp it reports beside. */
  private reading: Promise<Reading | null> | null = null;
  // Cleared when the query settles, not when a scrape gives up on it, so a stuck query costs one pool
  // client however many scrapes time out against it.
  private query: Promise<number> | null = null;

  constructor(
    private readonly options: DatabaseGaugeOptions<TDb>,
    private readonly binding: CollectorBinding<DatabaseGaugeSource<TDb>>,
    private readonly db: TDb,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  onModuleInit(): void {
    this.binding.bind(this);
  }

  onModuleDestroy(): void {
    this.binding.unbind(this);
  }

  /** The last successful read, however old; null until there is one. */
  latest(): Promise<Reading | null> {
    return (this.reading ??= this.refresh().finally(() => {
      this.reading = null;
    }));
  }

  private async refresh(): Promise<Reading | null> {
    try {
      const value = await this.readWithinDeadline();
      if (!Number.isFinite(value)) throw new Error(`read ${value}, not a number`);
      this.last = { value, readAtSec: Date.now() / 1000 };
    } catch (error) {
      this.warn(error);
    }
    return this.last;
  }

  private async readWithinDeadline(): Promise<number> {
    const query = (this.query ??= this.options.read(this.db).finally(() => {
      this.query = null;
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        query,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`query exceeded ${SCRAPE_TIMEOUT_MS}ms`)), SCRAPE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private warn(error: unknown): void {
    const now = Date.now();
    if (now - this.lastWarnAt < WARN_EVERY_MS) return;
    this.lastWarnAt = now;
    this.logger.warn({ collector: this.options.collector, err: toError(error) }, 'database gauge read failed');
  }
}

interface TimestampedCollector {
  collector: string;
  latest: () => Promise<Reading | null>;
}

// Every gauge this process defined, for the one timestamp metric they share.
const collectors: TimestampedCollector[] = [];

async function collectTimestamps(gauge: Gauge<string>): Promise<void> {
  const readings = await Promise.all(
    collectors.map(async ({ collector, latest }) => ({ collector, reading: await latest() })),
  );
  gauge.reset();
  for (const { collector, reading } of readings) if (reading) gauge.set({ collector }, reading.readAtSec);
}

/**
 * A gauge read from Postgres at scrape time. A failed read holds the last value, whose age shows on
 * `collector_last_success_timestamp_seconds`; until the first read succeeds there is no series at all,
 * since the 0 a bare gauge starts at would read as healthy.
 */
export function databaseGaugeProviders<TDb>(options: DatabaseGaugeOptions<TDb>): Provider[] {
  const binding = createCollectorBinding<DatabaseGaugeSource<TDb>>();
  const latest = async () => (await binding.current()?.latest()) ?? null;
  collectors.push({ collector: options.collector, latest });

  return [
    makeGaugeProvider({
      name: options.name,
      help: options.help,
      async collect(this: Gauge<string>) {
        const reading = await latest();
        if (reading) this.set(reading.value);
        else this.remove();
      },
    }),
    // The same provider from every gauge: Nest and the registry both keep one per name.
    makeGaugeProvider({
      name: COLLECTOR_LAST_SUCCESS_TIMESTAMP_SECONDS,
      help: 'Unix time a gauge read from Postgres was last read successfully, by collector. The gauge holds its value after it.',
      labelNames: ['collector'],
      collect(this: Gauge<string>) {
        return collectTimestamps(this);
      },
    }),
    {
      provide: Symbol(`DATABASE_GAUGE_${options.collector}`),
      inject: [DRIZZLE, PinoLogger],
      useFactory: (db: TDb, logger: PinoLogger) => new DatabaseGaugeSource(options, binding, db, logger),
    },
  ];
}

import type { Provider } from '@nestjs/common';
import { makeGaugeProvider } from '@willsoto/nestjs-prometheus';
import type { Pool } from 'pg';
import type { Gauge } from 'prom-client';
import { createCollectorBinding } from '../observability/metrics/collector-binding';

export const DB_POOL_CONNECTIONS = 'db_pool_connections';
export const DB_POOL_WAITING_CLIENTS = 'db_pool_waiting_clients';

export type PoolCounters = Pick<Pool, 'totalCount' | 'idleCount' | 'waitingCount'>;

const binding = createCollectorBinding<PoolCounters>();

export function bindPoolMetrics(pool: PoolCounters): void {
  binding.bind(pool);
}

export function unbindPoolMetrics(pool: PoolCounters): void {
  binding.unbind(pool);
}

export const POOL_METRIC_PROVIDERS: Provider[] = [
  makeGaugeProvider({
    name: DB_POOL_CONNECTIONS,
    help: 'Connections the pg pool holds: total open, and idle among them. total minus idle is checked out.',
    labelNames: ['state'],
    collect(this: Gauge<string>) {
      const pool = binding.current();
      this.reset();
      if (!pool) return;
      this.set({ state: 'total' }, pool.totalCount);
      this.set({ state: 'idle' }, pool.idleCount);
    },
  }),
  makeGaugeProvider({
    name: DB_POOL_WAITING_CLIENTS,
    help: 'Queries queued for a pg pool connection because every connection is checked out.',
    collect(this: Gauge<string>) {
      const pool = binding.current();
      if (pool) this.set(pool.waitingCount);
      else this.remove();
    },
  }),
];

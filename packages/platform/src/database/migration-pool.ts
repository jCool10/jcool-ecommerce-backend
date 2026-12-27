import { Pool } from 'pg';

const LOCK_TIMEOUT_DEFAULT_MS = 5_000;

function lockTimeoutMs(raw = process.env.MIGRATION_LOCK_TIMEOUT_MS): number {
  if (raw === undefined) return LOCK_TIMEOUT_DEFAULT_MS;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`MIGRATION_LOCK_TIMEOUT_MS must be a whole number of milliseconds, got "${raw}"`);
  }
  return Number(raw);
}

/**
 * The pool a service migrates through. While a migration waits for a table lock, every later query on
 * that table queues behind it, so the wait is bounded; the statements are not, as an index build may
 * take as long as it needs.
 */
export function createMigrationPool(connectionString: string): Pool {
  const pool = new Pool({ connectionString, lock_timeout: lockTimeoutMs() });
  // eslint-disable-next-line no-console -- runs in a release command, with no logger
  const report = (err: Error): void => console.error('Migration pool client error:', err.message);
  // The pool hears only its idle clients; without both listeners a lost connection crashes the process
  // before the migration's own error is reported.
  pool.on('error', () => undefined);
  pool.on('connect', (client) => client.on('error', report));
  return pool;
}

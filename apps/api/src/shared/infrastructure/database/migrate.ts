import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createMigrationPool } from '@jcool/platform/database';

// The default stays CWD-relative, which is what the app directory gives the test harness and
// drizzle-kit; the production image has no `src/` tree and sets MIGRATIONS_DIR to an absolute path.
// An env override rather than a directory expression: this file compiles to CJS for the app but is
// transformed to ESM under vitest, so neither __dirname nor import.meta works in both.
export const MIGRATIONS_FOLDER = process.env.MIGRATIONS_DIR ?? 'src/shared/infrastructure/database/migrations';

export async function runMigrations(
  connectionString = process.env.DATABASE_URL,
  migrationsFolder = MIGRATIONS_FOLDER,
): Promise<void> {
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to run migrations');
  }
  const pool = createMigrationPool(connectionString);
  try {
    await migrate(drizzle(pool), { migrationsFolder });
  } finally {
    await pool.end();
  }
}

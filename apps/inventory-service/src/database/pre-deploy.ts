import { migrateForDeploy } from './migrate';
import { runSeedStock } from './stock-top-up';

export interface PreDeployOptions {
  env?: Record<string, string | undefined>;
  migrationsFolder?: string;
  log?: Pick<Console, 'log' | 'warn' | 'error'>;
}

/**
 * Migrates, then, with `SEED_DEMO_STOCK=true`, seeds best effort: stock nobody received is for a demo
 * only. A failed migration skips the seed. Seed faults past the catalog's throw.
 */
export async function runPreDeploy({ env = process.env, migrationsFolder, log = console }: PreDeployOptions = {}) {
  const migrated = await migrateForDeploy({ connectionString: env.DATABASE_URL, migrationsFolder, log });
  if (migrated !== 0) return migrated;
  if (env.SEED_DEMO_STOCK !== 'true') {
    log.log('stock seed off: SEED_DEMO_STOCK is not true');
    return 0;
  }
  return runSeedStock({ bestEffort: true, env, log });
}

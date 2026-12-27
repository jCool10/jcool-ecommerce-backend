/**
 * Changes a user's role and revokes every access token minted under the old one:
 *
 *   DATABASE_URL=… REDIS_URL=… tsx scripts/set-user-role.ts <email> <ADMIN|CUSTOMER>
 *
 * The role rides in the access token, so a demotion alone would leave the old token an admin for up
 * to `JWT_ACCESS_TTL`. The session epoch is bumped with it, so those tokens are refused at once;
 * refresh tokens are left alone and the next refresh carries the new role. ADMIN is refused for an
 * email that was never verified.
 */
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { normalizeEmail } from '@jcool/kernel';
import { ROLES, type Role } from '@jcool/platform/rbac';
import { changeUserRole } from './change-user-role';

function parseArgs(argv: string[]): { email: string; role: Role } {
  const [email, role, ...extra] = argv;
  if (!email || !role || extra.length > 0 || !(ROLES as readonly string[]).includes(role)) {
    throw new Error(`usage: set-user-role <email> <${ROLES.join('|')}>`);
  }
  return { email: normalizeEmail(email), role: role as Role };
}

async function main(): Promise<void> {
  const { email, role } = parseArgs(process.argv.slice(2));
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required');
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) throw new Error('REDIS_URL is required');

  const pool = new Pool({ connectionString, max: 1 });
  const redis = new Redis(redisUrl);
  try {
    await changeUserRole(pool, redis, { email, role });
  } finally {
    await Promise.all([pool.end(), redis.quit()]);
  }
}

void main().catch((error: unknown) => {
  console.error('Set user role failed:', error);
  process.exit(1);
});

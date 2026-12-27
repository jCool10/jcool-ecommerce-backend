import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { SESSION_EPOCH_KEY_PREFIX } from '@jcool/auth-verifier';
import type { Role } from '@jcool/platform/rbac';
import { RAISE_EPOCH } from '../src/modules/user/infrastructure/redis-session-epoch.publisher';

export interface RoleChange {
  /** Normalized, as stored. */
  email: string;
  role: Role;
}

/**
 * Sets the role and bumps the session epoch in one statement, then publishes the epoch. ADMIN needs a
 * verified email: signup takes any address, so an unverified one says nothing about who holds the account.
 */
export async function changeUserRole(pool: Pool, redis: Redis, { email, role }: RoleChange): Promise<void> {
  const { rows } = await pool.query<{ id: string; token_epoch: number }>(
    `UPDATE users SET role = $2::role, token_epoch = token_epoch + 1, updated_at = now()
      WHERE email = $1 AND ($2::role <> 'ADMIN' OR email_verified_at IS NOT NULL)
      RETURNING id, token_epoch`,
    [email, role],
  );
  if (rows.length === 0) {
    const { rowCount } = await pool.query('SELECT 1 FROM users WHERE email = $1', [email]);
    throw new Error(
      rowCount === 0 ? `no user with email ${email}` : `${email} is not verified, so it cannot be made ${role}`,
    );
  }
  const { id, token_epoch: epoch } = rows[0];
  console.log(`User ${id} is now ${role}; session epoch ${epoch}.`);

  try {
    await redis.eval(RAISE_EPOCH, 1, SESSION_EPOCH_KEY_PREFIX + id, epoch);
  } catch (error) {
    throw new Error(
      'the database is updated but the epoch is not in Redis yet; the reconciler publishes it within one SESSION_EPOCH_RECONCILE_INTERVAL_MS',
      { cause: error },
    );
  }
  console.log('Epoch published: tokens minted before this are refused.');
}

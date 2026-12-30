import type { Pool } from 'pg';

/** Runs `run` while every UPDATE that sets `column` on `users` fails inside Postgres. */
export async function whileUserUpdatesFail<T>(
  pool: Pool,
  column: 'password_hash' | 'token_epoch' | 'email_verified_at',
  run: () => Promise<T>,
): Promise<T> {
  await pool.query(`
    CREATE FUNCTION refuse_user_update() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'user update refused by the test'; END $$;
    CREATE TRIGGER refuse_user_update BEFORE UPDATE OF ${column} ON users
      FOR EACH ROW EXECUTE FUNCTION refuse_user_update();
  `);
  try {
    return await run();
  } finally {
    await pool.query('DROP FUNCTION refuse_user_update() CASCADE');
  }
}

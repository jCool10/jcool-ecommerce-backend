-- No number maps to a uuid, so this converts empty tables only and stops at the first one with a row.
DO $$
DECLARE
  id_table text;
  has_rows boolean;
BEGIN
  FOREACH id_table IN ARRAY ARRAY[
    'users', 'refresh_tokens', 'email_verification_tokens', 'password_reset_tokens'
  ] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', id_table) INTO has_rows;
    IF has_rows THEN
      RAISE EXCEPTION 'table % holds rows with numeric ids: reset this database, see "Reset for uuid ids" in RUNBOOK.md', id_table;
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
DROP TABLE "identity_key_pin";--> statement-breakpoint
ALTER TABLE "email_verification_tokens" DROP CONSTRAINT "email_verification_tokens_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "password_reset_tokens" DROP CONSTRAINT "password_reset_tokens_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "refresh_tokens" DROP CONSTRAINT "refresh_tokens_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "users"
  DROP CONSTRAINT "ck_users_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "email_verification_tokens"
  DROP CONSTRAINT "ck_email_verification_tokens_id_routable",
  DROP CONSTRAINT "ck_email_verification_tokens_user_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "user_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "password_reset_tokens"
  DROP CONSTRAINT "ck_password_reset_tokens_id_routable",
  DROP CONSTRAINT "ck_password_reset_tokens_user_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "user_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "refresh_tokens"
  DROP CONSTRAINT "ck_refresh_tokens_id_routable",
  DROP CONSTRAINT "ck_refresh_tokens_user_id_routable",
  DROP CONSTRAINT "ck_refresh_tokens_family_id_routable",
  DROP CONSTRAINT "ck_refresh_tokens_replaced_by_token_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "user_id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "family_id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "replaced_by_token_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "email_verification_tokens" ADD CONSTRAINT "email_verification_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;

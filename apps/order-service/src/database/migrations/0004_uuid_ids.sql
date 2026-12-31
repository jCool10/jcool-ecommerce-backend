-- No number maps to a uuid, so this converts empty tables only and stops at the first one with a row.
DO $$
DECLARE
  id_table text;
  has_rows boolean;
BEGIN
  FOREACH id_table IN ARRAY ARRAY['orders', 'order_items', 'idempotency_keys', 'outbox', 'inbox'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', id_table) INTO has_rows;
    IF has_rows THEN
      RAISE EXCEPTION 'table % holds rows with numeric ids: reset this database, see "Reset for uuid ids" in RUNBOOK.md', id_table;
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "order_items" DROP CONSTRAINT "order_items_order_id_orders_id_fk";--> statement-breakpoint
ALTER TABLE "orders"
  DROP CONSTRAINT "ck_orders_id_routable",
  DROP CONSTRAINT "ck_orders_user_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "user_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "order_items"
  DROP CONSTRAINT "ck_order_items_id_routable",
  DROP CONSTRAINT "ck_order_items_order_id_routable",
  DROP CONSTRAINT "ck_order_items_sku_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "order_id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "sku_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "idempotency_keys"
  DROP CONSTRAINT "ck_idempotency_keys_id_routable",
  DROP CONSTRAINT "ck_idempotency_keys_order_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "order_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "outbox"
  DROP CONSTRAINT "ck_outbox_id_routable",
  DROP CONSTRAINT "ck_outbox_aggregate_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "aggregate_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "inbox"
  DROP CONSTRAINT "ck_inbox_id_routable",
  DROP CONSTRAINT "ck_inbox_message_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "message_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;

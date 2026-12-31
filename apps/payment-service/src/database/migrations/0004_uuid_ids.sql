-- No number maps to a uuid, so this converts empty tables only and stops at the first one with a row.
DO $$
DECLARE
  id_table text;
  has_rows boolean;
BEGIN
  FOREACH id_table IN ARRAY ARRAY['payments', 'payment_orders', 'payment_refunds', 'webhook_events', 'outbox'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', id_table) INTO has_rows;
    IF has_rows THEN
      RAISE EXCEPTION 'table % holds rows with numeric ids: reset this database, see "Reset for uuid ids" in RUNBOOK.md', id_table;
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "payment_refunds" DROP CONSTRAINT "payment_refunds_payment_id_payments_id_fk";--> statement-breakpoint
ALTER TABLE "payments"
  DROP CONSTRAINT "ck_payments_id_routable",
  DROP CONSTRAINT "ck_payments_order_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "order_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "payment_orders"
  DROP CONSTRAINT "ck_payment_orders_order_id_routable",
  ALTER COLUMN "order_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "payment_refunds"
  DROP CONSTRAINT "ck_payment_refunds_id_routable",
  DROP CONSTRAINT "ck_payment_refunds_order_id_routable",
  DROP CONSTRAINT "ck_payment_refunds_requested_by_routable",
  DROP CONSTRAINT "ck_payment_refunds_settled_by_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "order_id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "payment_id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "requested_by" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "settled_by" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "webhook_events"
  DROP CONSTRAINT "ck_webhook_events_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "outbox"
  DROP CONSTRAINT "ck_outbox_id_routable",
  DROP CONSTRAINT "ck_outbox_aggregate_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "aggregate_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;

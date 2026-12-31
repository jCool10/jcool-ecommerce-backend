-- No number maps to a uuid, so this converts empty tables only and stops at the first one with a row.
DO $$
DECLARE
  id_table text;
  has_rows boolean;
BEGIN
  FOREACH id_table IN ARRAY ARRAY['stock_levels', 'reservations', 'reservation_orders'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', id_table) INTO has_rows;
    IF has_rows THEN
      RAISE EXCEPTION 'table % holds rows with numeric ids: reset this database, see "Reset for uuid ids" in RUNBOOK.md', id_table;
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "reservation_orders"
  DROP CONSTRAINT "ck_reservation_orders_order_id_routable",
  ALTER COLUMN "order_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "reservations"
  DROP CONSTRAINT "ck_reservations_id_routable",
  DROP CONSTRAINT "ck_reservations_order_id_routable",
  DROP CONSTRAINT "ck_reservations_variant_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "order_id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "variant_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "stock_levels"
  DROP CONSTRAINT "ck_stock_levels_id_routable",
  DROP CONSTRAINT "ck_stock_levels_variant_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "variant_id" SET DATA TYPE uuid USING NULL;

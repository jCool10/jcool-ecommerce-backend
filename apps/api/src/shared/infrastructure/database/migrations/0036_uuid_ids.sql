-- No number maps to a uuid, so this converts empty tables only and stops at the first one with a row.
DO $$
DECLARE
  id_table text;
  has_rows boolean;
BEGIN
  FOREACH id_table IN ARRAY ARRAY[
    'categories', 'products', 'product_variants', 'prices', 'product_images',
    'carts', 'cart_items', 'media_assets', 'outbox', 'inbox'
  ] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', id_table) INTO has_rows;
    IF has_rows THEN
      RAISE EXCEPTION 'table % holds rows with numeric ids: reset this database, see "Reset for uuid ids" in RUNBOOK.md', id_table;
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "prices" DROP CONSTRAINT "prices_variant_id_product_variants_id_fk";--> statement-breakpoint
ALTER TABLE "product_images" DROP CONSTRAINT "product_images_product_id_products_id_fk";--> statement-breakpoint
ALTER TABLE "product_variants" DROP CONSTRAINT "product_variants_product_id_products_id_fk";--> statement-breakpoint
ALTER TABLE "products" DROP CONSTRAINT "products_category_id_categories_id_fk";--> statement-breakpoint
ALTER TABLE "cart_items" DROP CONSTRAINT "cart_items_cart_id_carts_id_fk";--> statement-breakpoint
ALTER TABLE "categories"
  DROP CONSTRAINT "ck_categories_id_routable",
  DROP CONSTRAINT "ck_categories_parent_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "parent_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "products"
  DROP CONSTRAINT "ck_products_id_routable",
  DROP CONSTRAINT "ck_products_category_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "category_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "product_variants"
  DROP CONSTRAINT "ck_product_variants_id_routable",
  DROP CONSTRAINT "ck_product_variants_product_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "product_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "prices"
  DROP CONSTRAINT "ck_prices_id_routable",
  DROP CONSTRAINT "ck_prices_variant_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "variant_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "product_images"
  DROP CONSTRAINT "ck_product_images_id_routable",
  DROP CONSTRAINT "ck_product_images_product_id_routable",
  DROP CONSTRAINT "ck_product_images_asset_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "product_id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "asset_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "carts"
  DROP CONSTRAINT "ck_carts_id_routable",
  DROP CONSTRAINT "ck_carts_user_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "user_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "cart_items"
  DROP CONSTRAINT "ck_cart_items_id_routable",
  DROP CONSTRAINT "ck_cart_items_cart_id_routable",
  DROP CONSTRAINT "ck_cart_items_sku_id_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "cart_id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "sku_id" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
ALTER TABLE "media_assets"
  DROP CONSTRAINT "ck_media_assets_id_routable",
  DROP CONSTRAINT "ck_media_assets_uploaded_by_routable",
  ALTER COLUMN "id" SET DATA TYPE uuid USING NULL,
  ALTER COLUMN "uploaded_by" SET DATA TYPE uuid USING NULL;--> statement-breakpoint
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
ALTER TABLE "prices" ADD CONSTRAINT "prices_variant_id_product_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."product_variants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_images" ADD CONSTRAINT "product_images_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_variants" ADD CONSTRAINT "product_variants_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_cart_id_carts_id_fk" FOREIGN KEY ("cart_id") REFERENCES "public"."carts"("id") ON DELETE cascade ON UPDATE no action;

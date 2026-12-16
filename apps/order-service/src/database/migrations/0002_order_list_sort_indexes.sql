CREATE INDEX "idx_orders_user_created_id" ON "orders" USING btree ("user_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_orders_created_id" ON "orders" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_orders_status_created_id" ON "orders" USING btree ("status","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
-- Last on purpose: DROP INDEX locks out reads of orders until the migration commits, so the builds
-- above run with reads still served.
DROP INDEX "idx_orders_user";

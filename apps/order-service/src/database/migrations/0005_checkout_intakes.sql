CREATE TYPE "public"."checkout_intake_status" AS ENUM('QUEUED', 'PROCESSING', 'PLACED', 'REFUSED', 'EXPIRED');--> statement-breakpoint
CREATE TABLE "checkout_intakes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" "checkout_intake_status" DEFAULT 'QUEUED' NOT NULL,
	"code" text,
	"order_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"lines" jsonb NOT NULL,
	"client_network" text,
	"lease_until" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "order_request_keys" (
	"user_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"order_id" uuid,
	"intake_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_request_keys_user_id_idempotency_key_pk" PRIMARY KEY("user_id","idempotency_key"),
	CONSTRAINT "ck_order_request_keys_one_target" CHECK (num_nonnulls("order_request_keys"."order_id", "order_request_keys"."intake_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "order_request_keys" ADD CONSTRAINT "order_request_keys_intake_id_checkout_intakes_id_fk" FOREIGN KEY ("intake_id") REFERENCES "public"."checkout_intakes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_checkout_intakes_queued" ON "checkout_intakes" USING btree ("created_at","id") WHERE "checkout_intakes"."status" = 'QUEUED';--> statement-breakpoint
CREATE INDEX "idx_checkout_intakes_leased" ON "checkout_intakes" USING btree ("lease_until") WHERE "checkout_intakes"."status" = 'PROCESSING';--> statement-breakpoint
CREATE INDEX "idx_checkout_intakes_open_user" ON "checkout_intakes" USING btree ("user_id") WHERE "checkout_intakes"."status" IN ('QUEUED', 'PROCESSING');--> statement-breakpoint
CREATE INDEX "idx_checkout_intakes_open_network" ON "checkout_intakes" USING btree ("client_network") WHERE "checkout_intakes"."status" IN ('QUEUED', 'PROCESSING');--> statement-breakpoint
CREATE INDEX "idx_checkout_intakes_settled_at" ON "checkout_intakes" USING btree ("settled_at") WHERE "checkout_intakes"."settled_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_order_request_keys_intake" ON "order_request_keys" USING btree ("intake_id") WHERE "order_request_keys"."intake_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_order_request_keys_created_at" ON "order_request_keys" USING btree ("created_at");--> statement-breakpoint
-- The keys already on orders. One written by the previous version after this is still found on its order.
INSERT INTO "order_request_keys" ("user_id", "idempotency_key", "order_id", "created_at")
SELECT "user_id", "idempotency_key", "id", "created_at" FROM "orders" WHERE "idempotency_key" IS NOT NULL;
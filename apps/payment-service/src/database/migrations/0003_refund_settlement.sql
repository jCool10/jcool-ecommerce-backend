ALTER TABLE "payment_refunds" ADD COLUMN "owed_minor" bigint;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "settled_by" bigint;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "settled_minor" bigint;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "settlement_note" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "dispute_stage" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "charge_read_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "idx_payment_refunds_unsettled" ON "payment_refunds" USING btree ("created_at") WHERE "payment_refunds"."status" = 'FAILED' and "payment_refunds"."settled_at" is null;--> statement-breakpoint
CREATE INDEX "idx_payments_dispute_open" ON "payments" USING btree ("dispute_stage") WHERE "payments"."dispute_stage" is not null;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "ck_payment_refunds_settled_by_routable" CHECK ("payment_refunds"."settled_by" >= 262144);--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "ck_payment_refunds_owed" CHECK ("payment_refunds"."owed_minor" is null or ("payment_refunds"."status" = 'FAILED' and "payment_refunds"."owed_minor" between 0 and "payment_refunds"."amount_minor"));--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "ck_payment_refunds_settlement" CHECK (num_nonnulls("payment_refunds"."settled_at", "payment_refunds"."settled_by", "payment_refunds"."settled_minor", "payment_refunds"."settlement_note") = 0 or (num_nonnulls("payment_refunds"."settled_at", "payment_refunds"."settled_by", "payment_refunds"."settled_minor", "payment_refunds"."settlement_note") = 4 and "payment_refunds"."status" = 'FAILED' and "payment_refunds"."settled_minor" > 0));--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "ck_payments_dispute_stage" CHECK ("payments"."dispute_stage" in ('needs_response', 'under_review', 'unclear'));
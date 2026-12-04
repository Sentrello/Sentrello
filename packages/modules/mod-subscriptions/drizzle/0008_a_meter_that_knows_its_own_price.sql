ALTER TABLE "subscriptions"."plan_meters" ADD COLUMN "included_micros" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions"."plan_meters" ADD COLUMN "minimum_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions"."plan_meters" ADD COLUMN "carry_periods" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions"."plan_meters" ADD COLUMN "bill_every" text DEFAULT 'period' NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions"."readings" ADD COLUMN "amount_micros" bigint;--> statement-breakpoint
ALTER TABLE "subscriptions"."usage_charges" ADD COLUMN "remainder_micros" bigint DEFAULT 0 NOT NULL;
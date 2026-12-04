CREATE TABLE "subscriptions"."discounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"profile_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"value" integer NOT NULL,
	"periods" integer,
	"list_unit_price_cents" integer NOT NULL,
	"applied_unit_price_cents" integer NOT NULL,
	"per_period_cents" integer NOT NULL,
	"applied_from" timestamp NOT NULL,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"ended_at" timestamp,
	"end_reason" text
);
--> statement-breakpoint
CREATE INDEX "subscription_discounts_org_idx" ON "subscriptions"."discounts" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "subscription_discounts_profile_idx" ON "subscriptions"."discounts" USING btree ("profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_discounts_open_uniq" ON "subscriptions"."discounts" USING btree ("profile_id") WHERE "subscriptions"."discounts"."ended_at" is null;
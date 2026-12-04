CREATE SCHEMA "subscriptions";
--> statement-breakpoint
CREATE TABLE "subscriptions"."dunning_cycles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"profile_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"state" text DEFAULT 'collecting' NOT NULL,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"next_attempt_at" timestamp,
	"attempts" jsonb NOT NULL,
	"closed_at" timestamp,
	CONSTRAINT "dunning_cycles_invoice_uniq" UNIQUE("invoice_id")
);
--> statement-breakpoint
CREATE TABLE "subscriptions"."dunning_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"start_after_days" integer NOT NULL,
	"retry_days" jsonb NOT NULL,
	CONSTRAINT "dunning_settings_organization_id_unique" UNIQUE("organization_id")
);
--> statement-breakpoint
CREATE INDEX "dunning_cycles_org_idx" ON "subscriptions"."dunning_cycles" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "dunning_cycles_profile_idx" ON "subscriptions"."dunning_cycles" USING btree ("profile_id");--> statement-breakpoint
CREATE INDEX "dunning_settings_org_idx" ON "subscriptions"."dunning_settings" USING btree ("organization_id");
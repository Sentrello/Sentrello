CREATE TABLE "subscriptions"."plan_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"profile_id" uuid NOT NULL,
	"key" text NOT NULL,
	"when" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"from_unit_price_cents" integer NOT NULL,
	"from_quantity" integer NOT NULL,
	"to_unit_price_cents" integer NOT NULL,
	"to_quantity" integer NOT NULL,
	"net_cents" integer NOT NULL,
	"tax_cents" integer NOT NULL,
	"total_cents" integer NOT NULL,
	"invoice_id" uuid,
	"credit_cents" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"applied_at" timestamp,
	CONSTRAINT "plan_changes_profile_key_uniq" UNIQUE("profile_id","key")
);
--> statement-breakpoint
CREATE TABLE "subscriptions"."settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"proration_policy" text NOT NULL,
	CONSTRAINT "settings_organization_id_unique" UNIQUE("organization_id")
);
--> statement-breakpoint
CREATE INDEX "plan_changes_org_idx" ON "subscriptions"."plan_changes" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "plan_changes_profile_idx" ON "subscriptions"."plan_changes" USING btree ("profile_id");--> statement-breakpoint
CREATE INDEX "subscription_settings_org_idx" ON "subscriptions"."settings" USING btree ("organization_id");
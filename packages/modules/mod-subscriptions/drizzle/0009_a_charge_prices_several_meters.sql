CREATE TABLE "subscriptions"."plan_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"plan_item_id" uuid NOT NULL,
	"name" text NOT NULL,
	"measure" text DEFAULT 'total' NOT NULL,
	"pricing" text DEFAULT 'each_tier' NOT NULL,
	"tiers" jsonb NOT NULL,
	"included_micros" bigint DEFAULT 0 NOT NULL,
	"minimum_cents" integer DEFAULT 0 NOT NULL,
	"carry_periods" integer DEFAULT 3 NOT NULL,
	"bill_every" text DEFAULT 'subscription' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "plan_usage_plan_name_uniq" UNIQUE("plan_item_id","name")
);
--> statement-breakpoint
CREATE TABLE "subscriptions"."usage_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"profile_id" uuid NOT NULL,
	"plan_usage_id" uuid NOT NULL,
	"period_start" timestamp NOT NULL,
	"period_end" timestamp NOT NULL,
	"quantities" jsonb NOT NULL,
	"amount_cents" integer NOT NULL,
	"remainder_micros" bigint DEFAULT 0 NOT NULL,
	"workings" jsonb NOT NULL,
	"invoice_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "usage_periods_period_uniq" UNIQUE("profile_id","plan_usage_id","period_start")
);
--> statement-breakpoint
ALTER TABLE "subscriptions"."plan_usage" ADD CONSTRAINT "plan_usage_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."usage_periods" ADD CONSTRAINT "usage_periods_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plan_usage_org_idx" ON "subscriptions"."plan_usage" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "plan_usage_plan_idx" ON "subscriptions"."plan_usage" USING btree ("plan_item_id");--> statement-breakpoint
CREATE INDEX "usage_periods_org_idx" ON "subscriptions"."usage_periods" USING btree ("organization_id");
CREATE TABLE "subscriptions"."meters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"label" text NOT NULL,
	"unit" text DEFAULT 'unit' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"archived_at" timestamp,
	CONSTRAINT "meters_org_code_uniq" UNIQUE("organization_id","code")
);
--> statement-breakpoint
CREATE TABLE "subscriptions"."plan_meters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"plan_item_id" uuid NOT NULL,
	"meter_id" uuid NOT NULL,
	"measure" text DEFAULT 'total' NOT NULL,
	"pricing" text DEFAULT 'each_tier' NOT NULL,
	"tiers" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "plan_meters_plan_meter_uniq" UNIQUE("plan_item_id","meter_id")
);
--> statement-breakpoint
CREATE TABLE "subscriptions"."readings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"profile_id" uuid NOT NULL,
	"meter_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"at" timestamp NOT NULL,
	"reference" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "readings_org_reference_uniq" UNIQUE("organization_id","reference","meter_id")
);
--> statement-breakpoint
CREATE TABLE "subscriptions"."usage_charges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"profile_id" uuid NOT NULL,
	"meter_id" uuid NOT NULL,
	"period_start" timestamp NOT NULL,
	"period_end" timestamp NOT NULL,
	"quantity" integer NOT NULL,
	"amount_cents" integer NOT NULL,
	"workings" jsonb NOT NULL,
	"invoice_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "usage_charges_period_uniq" UNIQUE("profile_id","meter_id","period_start")
);
--> statement-breakpoint
ALTER TABLE "subscriptions"."meters" ADD CONSTRAINT "meters_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."plan_meters" ADD CONSTRAINT "plan_meters_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."plan_meters" ADD CONSTRAINT "plan_meters_meter_id_meters_id_fk" FOREIGN KEY ("meter_id") REFERENCES "subscriptions"."meters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."readings" ADD CONSTRAINT "readings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."readings" ADD CONSTRAINT "readings_meter_id_meters_id_fk" FOREIGN KEY ("meter_id") REFERENCES "subscriptions"."meters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."usage_charges" ADD CONSTRAINT "usage_charges_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meters_org_idx" ON "subscriptions"."meters" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "plan_meters_org_idx" ON "subscriptions"."plan_meters" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "plan_meters_plan_idx" ON "subscriptions"."plan_meters" USING btree ("plan_item_id");--> statement-breakpoint
CREATE INDEX "readings_org_idx" ON "subscriptions"."readings" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "readings_window_idx" ON "subscriptions"."readings" USING btree ("profile_id","meter_id","at");--> statement-breakpoint
CREATE INDEX "usage_charges_org_idx" ON "subscriptions"."usage_charges" USING btree ("organization_id");
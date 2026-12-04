-- Every subscriptions row now says which organization owns it.
--
-- The column was always there and nothing enforced it. Across the platform
-- 191 tables carried `organization_id` and two had a foreign key for it,
-- both of those Better Auth's own, so deleting an organization left its rows
-- behind everywhere — invisible to the product, because every query filters
-- by organization, and found only by the sweeps that walk every row
-- regardless. In this repository that cost real time: 1,615 stale
-- `scheduling_settings` rows turned a four-second test suite into a
-- fifty-second one, because the reminder job loops each one.
--
-- These tables live in their own Postgres schema and the key points across it
-- at `public.organizations`, which Postgres is happy to do. That is the point
-- of doing it here rather than in code: with the constraint in the database,
-- `DELETE FROM organizations` reaches this module's tables whether or not the
-- module is installed, entitled or loaded. Nothing in application code could
-- promise that.
--
-- The orphans go first, because the constraint will not be created while a
-- row violates it. Deleted here are only rows whose organization no longer
-- exists: no query in the product can reach them, no screen lists them, and
-- no backup taken before this migration loses them.

DELETE FROM "subscriptions"."autopay_opt_outs" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "subscriptions"."autopay_opt_outs"."organization_id");--> statement-breakpoint
DELETE FROM "subscriptions"."cards_on_file" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "subscriptions"."cards_on_file"."organization_id");--> statement-breakpoint
DELETE FROM "subscriptions"."charge_attempts" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "subscriptions"."charge_attempts"."organization_id");--> statement-breakpoint
DELETE FROM "subscriptions"."dunning_cycles" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "subscriptions"."dunning_cycles"."organization_id");--> statement-breakpoint
DELETE FROM "subscriptions"."dunning_settings" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "subscriptions"."dunning_settings"."organization_id");--> statement-breakpoint
DELETE FROM "subscriptions"."plan_changes" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "subscriptions"."plan_changes"."organization_id");--> statement-breakpoint
DELETE FROM "subscriptions"."discounts" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "subscriptions"."discounts"."organization_id");--> statement-breakpoint
DELETE FROM "subscriptions"."settings" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "subscriptions"."settings"."organization_id");--> statement-breakpoint

ALTER TABLE "subscriptions"."autopay_opt_outs" ADD CONSTRAINT "autopay_opt_outs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."cards_on_file" ADD CONSTRAINT "cards_on_file_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."charge_attempts" ADD CONSTRAINT "charge_attempts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."dunning_cycles" ADD CONSTRAINT "dunning_cycles_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."dunning_settings" ADD CONSTRAINT "dunning_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."plan_changes" ADD CONSTRAINT "plan_changes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."discounts" ADD CONSTRAINT "discounts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions"."settings" ADD CONSTRAINT "settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
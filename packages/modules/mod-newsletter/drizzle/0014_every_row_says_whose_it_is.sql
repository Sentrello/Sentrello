-- Every newsletter row now says which organization owns it.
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

DELETE FROM "newsletter"."bounces" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."bounces"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."campaign_clicks" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."campaign_clicks"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."campaign_messages" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."campaign_messages"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."campaign_views" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."campaign_views"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."campaigns" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."campaigns"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."lists" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."lists"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."settings" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."settings"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."privacy_requests" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."privacy_requests"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."segments" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."segments"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."smtp_servers" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."smtp_servers"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."subscribers" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."subscribers"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."subscriptions" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."subscriptions"."organization_id");--> statement-breakpoint
DELETE FROM "newsletter"."templates" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "newsletter"."templates"."organization_id");--> statement-breakpoint

ALTER TABLE "newsletter"."bounces" ADD CONSTRAINT "bounces_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."campaign_clicks" ADD CONSTRAINT "campaign_clicks_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."campaign_messages" ADD CONSTRAINT "campaign_messages_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."campaign_views" ADD CONSTRAINT "campaign_views_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."campaigns" ADD CONSTRAINT "campaigns_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."lists" ADD CONSTRAINT "lists_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD CONSTRAINT "settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."privacy_requests" ADD CONSTRAINT "privacy_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."segments" ADD CONSTRAINT "segments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."smtp_servers" ADD CONSTRAINT "smtp_servers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."subscribers" ADD CONSTRAINT "subscribers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."subscriptions" ADD CONSTRAINT "subscriptions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter"."templates" ADD CONSTRAINT "templates_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
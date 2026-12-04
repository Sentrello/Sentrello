-- Every seo row now says which organization owns it.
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

DELETE FROM "seo"."ai_mentions" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."ai_mentions"."organization_id");--> statement-breakpoint
DELETE FROM "seo"."ai_prompts" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."ai_prompts"."organization_id");--> statement-breakpoint
DELETE FROM "seo"."audits" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."audits"."organization_id");--> statement-breakpoint
DELETE FROM "seo"."backlink_snapshots" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."backlink_snapshots"."organization_id");--> statement-breakpoint
DELETE FROM "seo"."keywords" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."keywords"."organization_id");--> statement-breakpoint
DELETE FROM "seo"."projects" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."projects"."organization_id");--> statement-breakpoint
DELETE FROM "seo"."rankings" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."rankings"."organization_id");--> statement-breakpoint
DELETE FROM "seo"."reports" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."reports"."organization_id");--> statement-breakpoint
DELETE FROM "seo"."settings" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."settings"."organization_id");--> statement-breakpoint
DELETE FROM "seo"."usage" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "seo"."usage"."organization_id");--> statement-breakpoint

ALTER TABLE "seo"."ai_mentions" ADD CONSTRAINT "ai_mentions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo"."ai_prompts" ADD CONSTRAINT "ai_prompts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo"."audits" ADD CONSTRAINT "audits_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo"."backlink_snapshots" ADD CONSTRAINT "backlink_snapshots_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo"."keywords" ADD CONSTRAINT "keywords_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo"."projects" ADD CONSTRAINT "projects_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo"."rankings" ADD CONSTRAINT "rankings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo"."reports" ADD CONSTRAINT "reports_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo"."settings" ADD CONSTRAINT "settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo"."usage" ADD CONSTRAINT "usage_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
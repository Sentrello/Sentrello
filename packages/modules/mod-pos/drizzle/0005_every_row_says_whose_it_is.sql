-- Every pos row now says which organization owns it.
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

DELETE FROM "pos"."adjustments" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."adjustments"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."closures" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."closures"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."drawer_events" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."drawer_events"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."drawers" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."drawers"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."modifier_groups" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."modifier_groups"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."modifiers" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."modifiers"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."operations" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."operations"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."product_modifier_groups" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."product_modifier_groups"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."receipt_issues" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."receipt_issues"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."receipts" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."receipts"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."settings" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."settings"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."ticket_line_modifiers" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."ticket_line_modifiers"."organization_id");--> statement-breakpoint
DELETE FROM "pos"."tickets" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "pos"."tickets"."organization_id");--> statement-breakpoint

ALTER TABLE "pos"."adjustments" ADD CONSTRAINT "adjustments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."closures" ADD CONSTRAINT "closures_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."drawer_events" ADD CONSTRAINT "drawer_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."drawers" ADD CONSTRAINT "drawers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."modifier_groups" ADD CONSTRAINT "modifier_groups_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."modifiers" ADD CONSTRAINT "modifiers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."operations" ADD CONSTRAINT "operations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."product_modifier_groups" ADD CONSTRAINT "product_modifier_groups_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."receipt_issues" ADD CONSTRAINT "receipt_issues_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."receipts" ADD CONSTRAINT "receipts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD CONSTRAINT "settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."ticket_line_modifiers" ADD CONSTRAINT "ticket_line_modifiers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD CONSTRAINT "tickets_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
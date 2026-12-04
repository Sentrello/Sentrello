-- Every row in this module now says which organization owns it.
--
-- `organization_id` was a text column and nothing more, here and in 189 other
-- tables across the platform. Two had a foreign key, both of them Better
-- Auth's own. So deleting an organization left this module's rows standing:
-- invisible to the product, because every query filters by organization, and
-- invisible to the business, because nothing lists them. What finds them are
-- the sweeps that walk every row regardless of organization — and those do not
-- just find them, they work on them. On 27 September 1,615 stale rows in one
-- table turned a four-second test suite into a fifty-second one, because the
-- job loops each one.
--
-- With the constraint in place, `DELETE FROM organizations` is the whole of
-- removing a business from an instance, and it reaches this module's schema
-- whether or not the module's code is loaded — which nothing else could do.
--
-- The orphans go first, because Postgres will not create the constraint while
-- a row violates it. This deletes only rows whose organization does not exist:
-- no query in the product can reach them, no screen lists them, and no report
-- counts them. Nothing is lost that anything could have found.

DELETE FROM "workflows"."definitions" WHERE "workflows"."definitions"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "workflows"."definitions"."organization_id");--> statement-breakpoint
DELETE FROM "workflows"."run_steps" WHERE "workflows"."run_steps"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "workflows"."run_steps"."organization_id");--> statement-breakpoint
DELETE FROM "workflows"."runs" WHERE "workflows"."runs"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "workflows"."runs"."organization_id");--> statement-breakpoint
DELETE FROM "workflows"."settings" WHERE "workflows"."settings"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "workflows"."settings"."organization_id");--> statement-breakpoint
DELETE FROM "workflows"."versions" WHERE "workflows"."versions"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "workflows"."versions"."organization_id");--> statement-breakpoint
DELETE FROM "mailbox"."apps" WHERE "mailbox"."apps"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "mailbox"."apps"."organization_id");--> statement-breakpoint
DELETE FROM "mailbox"."connections" WHERE "mailbox"."connections"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "mailbox"."connections"."organization_id");--> statement-breakpoint
DELETE FROM "mailbox"."entries" WHERE "mailbox"."entries"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "mailbox"."entries"."organization_id");--> statement-breakpoint
DELETE FROM "trash"."records" WHERE "trash"."records"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "trash"."records"."organization_id");--> statement-breakpoint
DELETE FROM "formulas"."fields" WHERE "formulas"."fields"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "formulas"."fields"."organization_id");--> statement-breakpoint

ALTER TABLE "workflows"."definitions" ADD CONSTRAINT "definitions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows"."run_steps" ADD CONSTRAINT "run_steps_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows"."runs" ADD CONSTRAINT "runs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows"."settings" ADD CONSTRAINT "settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows"."versions" ADD CONSTRAINT "versions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mailbox"."apps" ADD CONSTRAINT "apps_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mailbox"."connections" ADD CONSTRAINT "connections_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mailbox"."entries" ADD CONSTRAINT "entries_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trash"."records" ADD CONSTRAINT "records_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "formulas"."fields" ADD CONSTRAINT "fields_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
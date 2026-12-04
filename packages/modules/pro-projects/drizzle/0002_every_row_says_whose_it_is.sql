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

DELETE FROM "projects"."board_columns" WHERE "projects"."board_columns"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."board_columns"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."budgets" WHERE "projects"."budgets"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."budgets"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."budget_lines" WHERE "projects"."budget_lines"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."budget_lines"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."cost_entries" WHERE "projects"."cost_entries"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."cost_entries"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."cost_types" WHERE "projects"."cost_types"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."cost_types"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."hourly_rates" WHERE "projects"."hourly_rates"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."hourly_rates"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."projects" WHERE "projects"."projects"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."projects"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."project_schedules" WHERE "projects"."project_schedules"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."project_schedules"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."project_shares" WHERE "projects"."project_shares"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."project_shares"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."saved_views" WHERE "projects"."saved_views"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."saved_views"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."tasks" WHERE "projects"."tasks"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."tasks"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."task_activity" WHERE "projects"."task_activity"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."task_activity"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."task_relations" WHERE "projects"."task_relations"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."task_relations"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."task_statuses" WHERE "projects"."task_statuses"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."task_statuses"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."task_watchers" WHERE "projects"."task_watchers"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."task_watchers"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."time_entries" WHERE "projects"."time_entries"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."time_entries"."organization_id");--> statement-breakpoint
DELETE FROM "projects"."working_days" WHERE "projects"."working_days"."organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "projects"."working_days"."organization_id");--> statement-breakpoint

ALTER TABLE "projects"."board_columns" ADD CONSTRAINT "board_columns_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."budgets" ADD CONSTRAINT "budgets_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."budget_lines" ADD CONSTRAINT "budget_lines_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."cost_entries" ADD CONSTRAINT "cost_entries_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."cost_types" ADD CONSTRAINT "cost_types_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."hourly_rates" ADD CONSTRAINT "hourly_rates_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."projects" ADD CONSTRAINT "projects_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."project_schedules" ADD CONSTRAINT "project_schedules_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."project_shares" ADD CONSTRAINT "project_shares_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."saved_views" ADD CONSTRAINT "saved_views_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."tasks" ADD CONSTRAINT "tasks_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."task_activity" ADD CONSTRAINT "task_activity_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."task_relations" ADD CONSTRAINT "task_relations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."task_statuses" ADD CONSTRAINT "task_statuses_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."task_watchers" ADD CONSTRAINT "task_watchers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."time_entries" ADD CONSTRAINT "time_entries_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."working_days" ADD CONSTRAINT "working_days_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
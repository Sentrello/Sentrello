-- Every scheduling row now says which organization owns it.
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

DELETE FROM "scheduling"."scheduling_booking_events" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_booking_events"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_questions" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_questions"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_bookings" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_bookings"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_business_hours" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_business_hours"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_calendar_feeds" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_calendar_feeds"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_external_busy" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_external_busy"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_private_links" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_private_links"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_schedules" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_schedules"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_settings" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_settings"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_service_hosts" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_service_hosts"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_services" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_services"."organization_id");--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_time_off" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "scheduling"."scheduling_time_off"."organization_id");--> statement-breakpoint

ALTER TABLE "scheduling"."scheduling_booking_events" ADD CONSTRAINT "scheduling_booking_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_questions" ADD CONSTRAINT "scheduling_questions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_bookings" ADD CONSTRAINT "scheduling_bookings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_business_hours" ADD CONSTRAINT "scheduling_business_hours_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_calendar_feeds" ADD CONSTRAINT "scheduling_calendar_feeds_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_external_busy" ADD CONSTRAINT "scheduling_external_busy_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_private_links" ADD CONSTRAINT "scheduling_private_links_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_schedules" ADD CONSTRAINT "scheduling_schedules_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_settings" ADD CONSTRAINT "scheduling_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_service_hosts" ADD CONSTRAINT "scheduling_service_hosts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_services" ADD CONSTRAINT "scheduling_services_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_time_off" ADD CONSTRAINT "scheduling_time_off_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
-- Hours for a schedule that is gone.
--
-- Every table here carrying `organization_id` got a key to `organizations`
-- with ON DELETE CASCADE on 2026-09-27. Two were passed over, for the reason
-- a child table always is: they have no `organization_id` to key. An interval
-- belongs to the schedule; the schedule belongs to the business. With no key
-- to its parent either, it belonged to nothing a cascade could reach.
--
-- So closing a business deleted the schedules and left the weekly hours and
-- the date overrides standing — "Tuesdays, nine to twelve" attached to a
-- schedule id that resolves to nothing. Unreachable by any query, shown on no
-- screen, and invisible to a sweep that walks by organization, because these
-- rows have no organization to walk by.
--
-- Deleting a schedule through the screen never left them, because the route
-- removes both by hand first. A cascade from above the route — which is what
-- closing a business is — was never covered by that, and never could be.
--
-- The orphans go first: Postgres will not create a constraint while a row
-- violates it. Every row deleted here already points at a schedule that does
-- not exist, so nothing anybody can reach is lost.
DELETE FROM "scheduling"."scheduling_schedule_intervals" x WHERE NOT EXISTS (SELECT 1 FROM "scheduling"."scheduling_schedules" p WHERE p.id = x.schedule_id);--> statement-breakpoint
DELETE FROM "scheduling"."scheduling_date_overrides" x WHERE NOT EXISTS (SELECT 1 FROM "scheduling"."scheduling_schedules" p WHERE p.id = x.schedule_id);--> statement-breakpoint

ALTER TABLE "scheduling"."scheduling_date_overrides" ADD CONSTRAINT "scheduling_date_overrides_schedule_id_scheduling_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "scheduling"."scheduling_schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_schedule_intervals" ADD CONSTRAINT "scheduling_schedule_intervals_schedule_id_scheduling_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "scheduling"."scheduling_schedules"("id") ON DELETE cascade ON UPDATE no action;
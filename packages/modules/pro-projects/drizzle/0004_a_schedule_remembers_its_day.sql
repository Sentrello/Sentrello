-- The day of the month a schedule falls on. Its next date alone cannot say
-- it: a schedule on the 31st is clamped to the 28th in February, and stepped
-- from there it stayed on the 28th for good. Empty on every schedule already
-- here, which steps from its next date as before.
ALTER TABLE "projects"."project_schedules" ADD COLUMN "anchor_day" smallint;--> statement-breakpoint
ALTER TABLE "projects"."project_schedules" ADD CONSTRAINT "project_schedules_anchor_day_check" CHECK ("projects"."project_schedules"."anchor_day" BETWEEN 1 AND 31);
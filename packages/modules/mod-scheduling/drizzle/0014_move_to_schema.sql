-- These tables move out of `public` and into a schema of their own.
--
-- Uninstalling a module has to be one statement against a boundary Postgres
-- enforces — DROP SCHEMA scheduling CASCADE, plus this module's own
-- migrations table — rather than a hand-kept list of table names that goes
-- stale the first time somebody adds one and forgets. A `scheduling_` prefix
-- reads like a boundary and is not one.
--
-- ALTER TABLE ... SET SCHEMA is metadata only: it moves the table with its
-- indexes, constraints and owned sequences, and rewrites no rows. There are no
-- foreign keys into these tables from outside and none out of them, checked
-- against the live database before this was written.
--
-- One migration, so Postgres runs it in one transaction: every table moves or
-- none does. A half-moved schema would leave the module looking in two places
-- at once, which is the one outcome worth designing against.
--
-- IF EXISTS on each, because a fresh install runs this in the same boot that
-- created them, and running it twice must be harmless.
CREATE SCHEMA IF NOT EXISTS "scheduling";

ALTER TABLE IF EXISTS "public"."scheduling_settings" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_services" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_schedules" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_schedule_intervals" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_date_overrides" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_business_hours" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_time_off" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_questions" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_service_hosts" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_calendar_feeds" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_external_busy" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_bookings" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_private_links" SET SCHEMA "scheduling";
ALTER TABLE IF EXISTS "public"."scheduling_booking_events" SET SCHEMA "scheduling";

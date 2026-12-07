-- Booking's own timezone becomes optional: null follows the business's zone
-- on the organization, resolved whenever it is read.
--
-- Every row was created as "UTC" by the column default, and an emptied box
-- on the settings screen also saved "UTC", so a stored "UTC" cannot be told
-- apart from one nobody chose. It is cleared. For a business with no zone of
-- its own that changes nothing, because unset still means UTC. For one with
-- a zone, it was the bug: the onboarding step already counted "UTC" as not
-- set, and hours of nine to five ran at two to ten in the morning in Denver.
ALTER TABLE "scheduling"."scheduling_settings" ALTER COLUMN "time_zone" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_settings" ALTER COLUMN "time_zone" DROP NOT NULL;--> statement-breakpoint
UPDATE "scheduling"."scheduling_settings" SET "time_zone" = NULL WHERE "time_zone" IN ('UTC', '');

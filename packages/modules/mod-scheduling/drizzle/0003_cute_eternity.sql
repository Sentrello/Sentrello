CREATE TABLE "scheduling_date_overrides" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"schedule_id" uuid NOT NULL,
	"on_date" text NOT NULL,
	"closed" boolean DEFAULT false NOT NULL,
	"starts_at" text,
	"ends_at" text,
	CONSTRAINT "scheduling_date_overrides_unique" UNIQUE("schedule_id","on_date","starts_at")
);
--> statement-breakpoint
CREATE TABLE "scheduling_schedule_intervals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"schedule_id" uuid NOT NULL,
	"weekday" integer NOT NULL,
	"starts_at" text NOT NULL,
	"ends_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scheduling_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"time_zone" text,
	"owner_user_id" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "scheduling_bookings" ADD COLUMN "manage_token" text;--> statement-breakpoint
ALTER TABLE "scheduling_bookings" ADD COLUMN "rescheduled_from" timestamp;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "buffer_before_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "schedule_id" uuid;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "minimum_notice_minutes" integer;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "rolling_days" integer;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "window_starts_on" text;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "window_ends_on" text;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "requires_confirmation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "location_kind" text DEFAULT 'in_person' NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "location_detail" text;--> statement-breakpoint
CREATE INDEX "scheduling_date_overrides_idx" ON "scheduling_date_overrides" USING btree ("schedule_id","on_date");--> statement-breakpoint
CREATE INDEX "scheduling_schedule_intervals_idx" ON "scheduling_schedule_intervals" USING btree ("schedule_id","weekday");--> statement-breakpoint
CREATE INDEX "scheduling_schedules_org_idx" ON "scheduling_schedules" USING btree ("organization_id");
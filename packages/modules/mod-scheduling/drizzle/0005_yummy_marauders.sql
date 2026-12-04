ALTER TABLE "scheduling_bookings" ADD COLUMN "series_id" uuid;--> statement-breakpoint
ALTER TABLE "scheduling_bookings" ADD COLUMN "series_index" integer;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "recurring_max" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "recurring_interval" text DEFAULT 'weekly' NOT NULL;
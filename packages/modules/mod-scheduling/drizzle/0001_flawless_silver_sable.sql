ALTER TABLE "scheduling_bookings" ADD COLUMN "reminder_sent_at" timestamp;--> statement-breakpoint
ALTER TABLE "scheduling_settings" ADD COLUMN "reminder_hours_before" integer DEFAULT 24 NOT NULL;
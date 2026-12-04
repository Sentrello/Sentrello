ALTER TABLE "scheduling"."scheduling_bookings" ADD COLUMN "invoice_error" text;--> statement-breakpoint
ALTER TABLE "scheduling"."scheduling_bookings" ADD COLUMN "invoice_failed_at" timestamp;
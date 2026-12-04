ALTER TABLE "scheduling_bookings" ADD COLUMN "customer_address" text;--> statement-breakpoint
ALTER TABLE "scheduling_bookings" ADD COLUMN "customer_postcode" text;--> statement-breakpoint
ALTER TABLE "scheduling_settings" ADD COLUMN "service_area_codes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "check_service_area" boolean DEFAULT false NOT NULL;
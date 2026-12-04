CREATE TABLE "scheduling_service_hosts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"service_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"schedule_id" uuid,
	"priority" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "scheduling_service_hosts_unique" UNIQUE("service_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "scheduling_bookings" ADD COLUMN "host_user_ids" jsonb;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "assignment" text DEFAULT 'single' NOT NULL;--> statement-breakpoint
CREATE INDEX "scheduling_service_hosts_service_idx" ON "scheduling_service_hosts" USING btree ("service_id");
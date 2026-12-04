CREATE TABLE "scheduling_booking_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"booking_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor" text NOT NULL,
	"detail" jsonb,
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "scheduling_booking_events_booking_idx" ON "scheduling_booking_events" USING btree ("booking_id","at");--> statement-breakpoint
CREATE INDEX "scheduling_booking_events_org_idx" ON "scheduling_booking_events" USING btree ("organization_id");
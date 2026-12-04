CREATE TABLE "scheduling_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"service_id" uuid NOT NULL,
	"label" text NOT NULL,
	"kind" text DEFAULT 'text' NOT NULL,
	"options" jsonb,
	"required" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "scheduling_bookings" ADD COLUMN "answers" jsonb;--> statement-breakpoint
CREATE INDEX "scheduling_questions_service_idx" ON "scheduling_questions" USING btree ("service_id","position");
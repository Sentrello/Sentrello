CREATE TABLE "scheduling_calendar_feeds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"last_fetched_at" timestamp,
	"last_error" text,
	"last_count" integer,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scheduling_external_busy" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"feed_id" uuid NOT NULL,
	"user_id" text,
	"starts_at" timestamp NOT NULL,
	"ends_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE INDEX "scheduling_calendar_feeds_org_idx" ON "scheduling_calendar_feeds" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "scheduling_external_busy_when_idx" ON "scheduling_external_busy" USING btree ("organization_id","starts_at");--> statement-breakpoint
CREATE INDEX "scheduling_external_busy_feed_idx" ON "scheduling_external_busy" USING btree ("feed_id");
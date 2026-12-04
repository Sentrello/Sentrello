ALTER TABLE "newsletter"."settings" ADD COLUMN "vacuum_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "vacuum_interval" text DEFAULT 'weekly' NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "vacuum_last_run_at" timestamp;
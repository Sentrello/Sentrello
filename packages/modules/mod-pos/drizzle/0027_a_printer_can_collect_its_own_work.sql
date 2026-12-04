CREATE TABLE "pos"."print_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"printer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"body" text NOT NULL,
	"cut" boolean DEFAULT true NOT NULL,
	"drawer_pin" integer,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"collected_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "pos"."printers" ADD COLUMN "transport" text DEFAULT 'socket' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."printers" ADD COLUMN "poll_token" text;--> statement-breakpoint
ALTER TABLE "pos"."printers" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pos"."printers" ADD COLUMN "status_text" text;--> statement-breakpoint
ALTER TABLE "pos"."printers" ADD COLUMN "last_media_type" text;--> statement-breakpoint
ALTER TABLE "pos"."print_jobs" ADD CONSTRAINT "print_jobs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."print_jobs" ADD CONSTRAINT "print_jobs_printer_id_printers_id_fk" FOREIGN KEY ("printer_id") REFERENCES "pos"."printers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_print_jobs_waiting" ON "pos"."print_jobs" USING btree ("organization_id","printer_id","status","created_at");--> statement-breakpoint
ALTER TABLE "pos"."printers" ADD CONSTRAINT "pos_printers_poll" UNIQUE("poll_token");
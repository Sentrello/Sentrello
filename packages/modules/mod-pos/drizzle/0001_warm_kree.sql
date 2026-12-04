CREATE TABLE "pos"."drawer_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"drawer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"ticket_id" uuid,
	"note" text,
	"user_id" text,
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos"."drawers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"terminal_id" text,
	"user_id" text NOT NULL,
	"opening_float_cents" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"counted_cents" integer,
	"variance_cents" integer,
	"opened_at" timestamp DEFAULT now() NOT NULL,
	"closed_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "pos"."drawer_events" ADD CONSTRAINT "drawer_events_drawer_id_drawers_id_fk" FOREIGN KEY ("drawer_id") REFERENCES "pos"."drawers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_drawer_events_org_idx" ON "pos"."drawer_events" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "pos_drawer_events_drawer_idx" ON "pos"."drawer_events" USING btree ("drawer_id");--> statement-breakpoint
CREATE INDEX "pos_drawers_org_idx" ON "pos"."drawers" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "pos_drawers_status_idx" ON "pos"."drawers" USING btree ("organization_id","status");
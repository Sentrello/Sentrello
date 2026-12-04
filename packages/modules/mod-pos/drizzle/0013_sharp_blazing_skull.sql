CREATE TABLE "pos"."line_fires" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"ticket_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"round" integer NOT NULL,
	"quantity" integer NOT NULL,
	"name" text NOT NULL,
	"note" text,
	"terminal_id" text,
	"fired_by" text,
	"fired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"served_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "pos"."line_fires" ADD CONSTRAINT "line_fires_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."line_fires" ADD CONSTRAINT "line_fires_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "pos"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_line_fires_ticket_idx" ON "pos"."line_fires" USING btree ("ticket_id","round");--> statement-breakpoint
CREATE INDEX "pos_line_fires_open_idx" ON "pos"."line_fires" USING btree ("organization_id","fired_at") WHERE served_at IS NULL;
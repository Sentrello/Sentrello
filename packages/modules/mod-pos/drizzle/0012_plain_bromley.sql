CREATE TABLE "pos"."bill_parts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"ticket_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"label" text,
	"amount_cents" integer NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"tender_method" text,
	"cash_cents" integer,
	"card_cents" integer,
	"rounding_cents" integer,
	"drawer_id" uuid,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pos_bill_parts_once" UNIQUE("ticket_id","position")
);
--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "split_allowed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "split_max_ways" integer;--> statement-breakpoint
ALTER TABLE "pos"."bill_parts" ADD CONSTRAINT "bill_parts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."bill_parts" ADD CONSTRAINT "bill_parts_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "pos"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_bill_parts_ticket_idx" ON "pos"."bill_parts" USING btree ("ticket_id","position");
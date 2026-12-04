CREATE TABLE "pos"."tips" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"ticket_id" uuid NOT NULL,
	"bill_part_id" uuid,
	"user_id" text NOT NULL,
	"drawer_id" uuid,
	"kind" text DEFAULT 'charged' NOT NULL,
	"amount_cents" integer NOT NULL,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	"paid_by" text,
	"paid_drawer_id" uuid
);
--> statement-breakpoint
ALTER TABLE "pos"."tips" ADD CONSTRAINT "tips_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."tips" ADD CONSTRAINT "tips_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "pos"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_tips_ticket_idx" ON "pos"."tips" USING btree ("organization_id","ticket_id");--> statement-breakpoint
CREATE INDEX "pos_tips_owed_idx" ON "pos"."tips" USING btree ("organization_id","user_id") WHERE paid_at IS NULL;
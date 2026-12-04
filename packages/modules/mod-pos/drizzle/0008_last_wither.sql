CREATE TABLE "pos"."card_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"ticket_id" uuid NOT NULL,
	"source" text DEFAULT 'terminal' NOT NULL,
	"reference" text NOT NULL,
	"brand" text,
	"last_four" text,
	"auth_code" text,
	"amount_cents" integer NOT NULL,
	"tip_cents" integer DEFAULT 0 NOT NULL,
	"reader_id" text,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pos_card_payments_once" UNIQUE("organization_id","source","reference")
);
--> statement-breakpoint
ALTER TABLE "pos"."card_payments" ADD CONSTRAINT "card_payments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."card_payments" ADD CONSTRAINT "card_payments_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "pos"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_card_payments_ticket_idx" ON "pos"."card_payments" USING btree ("organization_id","ticket_id");
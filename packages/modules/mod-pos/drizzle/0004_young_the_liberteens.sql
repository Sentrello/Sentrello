CREATE TABLE "pos"."receipt_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"receipt_id" uuid NOT NULL,
	"copy_number" integer NOT NULL,
	"channel" text DEFAULT 'print' NOT NULL,
	"sent_to" text,
	"user_id" text,
	"at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "pos_receipt_issues_copy_once" UNIQUE("receipt_id","copy_number")
);
--> statement-breakpoint
CREATE TABLE "pos"."receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"ticket_id" uuid NOT NULL,
	"order_id" uuid,
	"number" text NOT NULL,
	"sequence" integer NOT NULL,
	"kind" text DEFAULT 'sale' NOT NULL,
	"reverses_receipt_id" uuid,
	"token" text NOT NULL,
	"document" jsonb NOT NULL,
	"issued_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "pos_receipts_once" UNIQUE("organization_id","ticket_id","kind"),
	CONSTRAINT "pos_receipts_number_once" UNIQUE("organization_id","sequence"),
	CONSTRAINT "pos_receipts_token_once" UNIQUE("token")
);
--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "cash_rounding_cents" integer;--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "cash_cents" integer;--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "card_cents" integer;--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "rounding_cents" integer;--> statement-breakpoint
ALTER TABLE "pos"."receipt_issues" ADD CONSTRAINT "receipt_issues_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "pos"."receipts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."receipts" ADD CONSTRAINT "receipts_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "pos"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_receipt_issues_org_idx" ON "pos"."receipt_issues" USING btree ("organization_id","at");--> statement-breakpoint
CREATE INDEX "pos_receipts_org_idx" ON "pos"."receipts" USING btree ("organization_id","issued_at");
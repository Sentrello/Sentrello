CREATE TABLE "pos"."adjustments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"ticket_id" uuid NOT NULL,
	"line_id" uuid,
	"kind" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"reason" text NOT NULL,
	"performed_by" text NOT NULL,
	"approved_by" text,
	"drawer_id" uuid,
	"order_id" uuid,
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos"."closures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"drawer_id" uuid NOT NULL,
	"z_number" integer NOT NULL,
	"terminal_id" text,
	"user_id" text NOT NULL,
	"closed_by" text NOT NULL,
	"opened_at" timestamp NOT NULL,
	"closed_at" timestamp DEFAULT now() NOT NULL,
	"opening_float_cents" integer DEFAULT 0 NOT NULL,
	"cash_sales_cents" integer DEFAULT 0 NOT NULL,
	"cash_refunds_cents" integer DEFAULT 0 NOT NULL,
	"payouts_cents" integer DEFAULT 0 NOT NULL,
	"drops_cents" integer DEFAULT 0 NOT NULL,
	"card_sales_cents" integer DEFAULT 0 NOT NULL,
	"sales_count" integer DEFAULT 0 NOT NULL,
	"expected_cents" integer NOT NULL,
	"counted_cents" integer NOT NULL,
	"variance_cents" integer NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "pos_closures_drawer_once" UNIQUE("drawer_id"),
	CONSTRAINT "pos_closures_z_once" UNIQUE("organization_id","z_number")
);
--> statement-breakpoint
CREATE TABLE "pos"."settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"staff_discount_max_pct" integer DEFAULT 10 NOT NULL,
	"staff_discount_max_cents" integer DEFAULT 1000,
	"manager_discount_max_pct" integer DEFAULT 100 NOT NULL,
	"manager_discount_max_cents" integer,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "tender_method" text;--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "drawer_id" uuid;--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "paid_cents" integer;--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "discount_tax_cents" integer;--> statement-breakpoint
ALTER TABLE "pos"."adjustments" ADD CONSTRAINT "adjustments_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "pos"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."closures" ADD CONSTRAINT "closures_drawer_id_drawers_id_fk" FOREIGN KEY ("drawer_id") REFERENCES "pos"."drawers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_adjustments_org_idx" ON "pos"."adjustments" USING btree ("organization_id","at");--> statement-breakpoint
CREATE INDEX "pos_adjustments_ticket_idx" ON "pos"."adjustments" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "pos_adjustments_drawer_idx" ON "pos"."adjustments" USING btree ("drawer_id");--> statement-breakpoint
CREATE INDEX "pos_closures_org_idx" ON "pos"."closures" USING btree ("organization_id","closed_at");
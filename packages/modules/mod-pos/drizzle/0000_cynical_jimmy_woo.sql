CREATE SCHEMA "pos";
--> statement-breakpoint
CREATE TABLE "pos"."modifier_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"prompt" text,
	"min_choices" integer DEFAULT 0 NOT NULL,
	"max_choices" integer,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos"."modifiers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"group_id" uuid NOT NULL,
	"name" text NOT NULL,
	"price_cents" integer DEFAULT 0 NOT NULL,
	"multiplier_pct" integer DEFAULT 100 NOT NULL,
	"preselected" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos"."product_modifier_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "pos_pmg_once" UNIQUE("product_id","group_id")
);
--> statement-breakpoint
CREATE TABLE "pos"."ticket_line_modifiers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"ticket_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"modifier_id" uuid,
	"name" text NOT NULL,
	"price_cents" integer DEFAULT 0 NOT NULL,
	"multiplier_pct" integer DEFAULT 100 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos"."tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"number" text NOT NULL,
	"terminal_id" text,
	"order_type" text DEFAULT 'takeaway' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"table_id" uuid,
	"guests" integer,
	"server_id" text,
	"checkout_token" text,
	"order_id" uuid,
	"parent_ticket_id" uuid,
	"opened_at" timestamp DEFAULT now() NOT NULL,
	"closed_at" timestamp,
	CONSTRAINT "pos_tickets_number_once" UNIQUE("organization_id","number")
);
--> statement-breakpoint
ALTER TABLE "pos"."modifiers" ADD CONSTRAINT "modifiers_group_id_modifier_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "pos"."modifier_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."product_modifier_groups" ADD CONSTRAINT "product_modifier_groups_group_id_modifier_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "pos"."modifier_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."ticket_line_modifiers" ADD CONSTRAINT "ticket_line_modifiers_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "pos"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_modifier_groups_org_idx" ON "pos"."modifier_groups" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "pos_modifiers_org_idx" ON "pos"."modifiers" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "pos_modifiers_group_idx" ON "pos"."modifiers" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "pos_pmg_org_idx" ON "pos"."product_modifier_groups" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "pos_tlm_org_idx" ON "pos"."ticket_line_modifiers" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "pos_tlm_ticket_idx" ON "pos"."ticket_line_modifiers" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "pos_tickets_org_idx" ON "pos"."tickets" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "pos_tickets_status_idx" ON "pos"."tickets" USING btree ("organization_id","status");
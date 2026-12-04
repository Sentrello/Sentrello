CREATE TABLE "pos"."floors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"background_path" text,
	"background_width" integer,
	"background_height" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pos_floors_name_once" UNIQUE("organization_id","name")
);
--> statement-breakpoint
CREATE TABLE "pos"."tables" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"floor_id" uuid NOT NULL,
	"name" text NOT NULL,
	"seats" integer,
	"x" integer DEFAULT 0 NOT NULL,
	"y" integer DEFAULT 0 NOT NULL,
	"width" integer DEFAULT 800 NOT NULL,
	"height" integer DEFAULT 800 NOT NULL,
	"rotation" integer DEFAULT 0 NOT NULL,
	"shape" text DEFAULT 'rect' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pos_tables_name_once" UNIQUE("organization_id","name")
);
--> statement-breakpoint
CREATE TABLE "pos"."ticket_tables" (
	"ticket_id" uuid NOT NULL,
	"table_id" uuid NOT NULL,
	CONSTRAINT "pos_ticket_tables_once" UNIQUE("ticket_id","table_id")
);
--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "pos"."floors" ADD CONSTRAINT "floors_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."tables" ADD CONSTRAINT "tables_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."tables" ADD CONSTRAINT "tables_floor_id_floors_id_fk" FOREIGN KEY ("floor_id") REFERENCES "pos"."floors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."ticket_tables" ADD CONSTRAINT "ticket_tables_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "pos"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."ticket_tables" ADD CONSTRAINT "ticket_tables_table_id_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "pos"."tables"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_floors_org_idx" ON "pos"."floors" USING btree ("organization_id","position");--> statement-breakpoint
CREATE INDEX "pos_tables_floor_idx" ON "pos"."tables" USING btree ("organization_id","floor_id");--> statement-breakpoint
CREATE INDEX "pos_ticket_tables_table_idx" ON "pos"."ticket_tables" USING btree ("table_id");
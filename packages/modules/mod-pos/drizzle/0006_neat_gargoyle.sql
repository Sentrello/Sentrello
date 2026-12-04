CREATE TABLE "pos"."order_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"shows_table_selection" boolean DEFAULT false NOT NULL,
	"shows_guest_count" boolean DEFAULT false NOT NULL,
	"fires_to_kitchen" boolean DEFAULT false NOT NULL,
	"prepaid" boolean DEFAULT true NOT NULL,
	"closes_on_payment" boolean DEFAULT true NOT NULL,
	"requires_customer" boolean DEFAULT false NOT NULL,
	"is_delivery" boolean DEFAULT false NOT NULL,
	"asks_for_here_or_to_go" boolean DEFAULT false NOT NULL,
	"pre_authorises" boolean DEFAULT false NOT NULL,
	"is_tab" boolean DEFAULT false NOT NULL,
	"allows_seats" boolean DEFAULT false NOT NULL,
	"consolidates_lines" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pos_order_types_code_once" UNIQUE("organization_id","code")
);
--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "order_type_id" uuid;--> statement-breakpoint
ALTER TABLE "pos"."order_types" ADD CONSTRAINT "order_types_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_order_types_org_idx" ON "pos"."order_types" USING btree ("organization_id","position");--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD CONSTRAINT "tickets_order_type_id_order_types_id_fk" FOREIGN KEY ("order_type_id") REFERENCES "pos"."order_types"("id") ON DELETE no action ON UPDATE no action;
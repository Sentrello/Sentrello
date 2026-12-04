CREATE TABLE "pos"."way_prices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"variant_id" uuid NOT NULL,
	"order_type_id" uuid NOT NULL,
	"price_cents" integer NOT NULL,
	CONSTRAINT "pos_way_prices_once" UNIQUE("variant_id","order_type_id")
);
--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "contact_id" uuid;--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "awaiting_close" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."way_prices" ADD CONSTRAINT "way_prices_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."way_prices" ADD CONSTRAINT "way_prices_order_type_id_order_types_id_fk" FOREIGN KEY ("order_type_id") REFERENCES "pos"."order_types"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_way_prices_org_idx" ON "pos"."way_prices" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD CONSTRAINT "tickets_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE set null ON UPDATE no action;
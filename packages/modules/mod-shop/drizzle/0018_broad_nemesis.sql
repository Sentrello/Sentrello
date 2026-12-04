CREATE TABLE "shop"."applied_payment_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"order_id" uuid NOT NULL,
	"event_id" text NOT NULL,
	"status" text NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shop_applied_events_once" UNIQUE("organization_id","event_id")
);
--> statement-breakpoint
ALTER TABLE "shop"."applied_payment_events" ADD CONSTRAINT "applied_payment_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shop_applied_events_order_idx" ON "shop"."applied_payment_events" USING btree ("organization_id","order_id");
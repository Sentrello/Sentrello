CREATE TABLE "shop"."stock_layers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"variant_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"remaining" integer NOT NULL,
	"unit_cost_cents" integer NOT NULL,
	"reference" text,
	"received_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shop"."settings" ADD COLUMN "cost_basis" text DEFAULT 'fifo' NOT NULL;--> statement-breakpoint
CREATE INDEX "shop_stock_layers_org_idx" ON "shop"."stock_layers" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_stock_layers_variant_idx" ON "shop"."stock_layers" USING btree ("variant_id","received_at");
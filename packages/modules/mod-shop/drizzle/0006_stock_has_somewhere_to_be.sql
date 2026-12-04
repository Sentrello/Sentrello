CREATE TABLE "shop"."allocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"order_line_id" uuid NOT NULL,
	"stock_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."stock" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"quantity" integer DEFAULT 0 NOT NULL,
	"allocated" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_stock_place" UNIQUE("warehouse_id","variant_id")
);
--> statement-breakpoint
CREATE TABLE "shop"."stock_moves" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"stock_id" uuid NOT NULL,
	"delta" integer NOT NULL,
	"reason" text NOT NULL,
	"reference" text,
	"note" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."warehouse_zones" (
	"warehouse_id" uuid NOT NULL,
	"zone_id" uuid NOT NULL,
	CONSTRAINT "shop_warehouse_zones_pair" UNIQUE("warehouse_id","zone_id")
);
--> statement-breakpoint
CREATE TABLE "shop"."warehouses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"address_line1" text,
	"address_line2" text,
	"city" text,
	"region" text,
	"postcode" text,
	"country" text,
	"email" text,
	"collection" boolean DEFAULT false NOT NULL,
	"sellable" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_warehouses_org_slug" UNIQUE("organization_id","slug")
);
--> statement-breakpoint
CREATE INDEX "shop_allocations_org_idx" ON "shop"."allocations" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_allocations_line_idx" ON "shop"."allocations" USING btree ("order_line_id");--> statement-breakpoint
CREATE INDEX "shop_allocations_stock_idx" ON "shop"."allocations" USING btree ("stock_id");--> statement-breakpoint
CREATE INDEX "shop_stock_org_idx" ON "shop"."stock" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_stock_variant_idx" ON "shop"."stock" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "shop_stock_moves_org_idx" ON "shop"."stock_moves" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "shop_stock_moves_stock_idx" ON "shop"."stock_moves" USING btree ("stock_id");--> statement-breakpoint
CREATE INDEX "shop_warehouses_org_idx" ON "shop"."warehouses" USING btree ("organization_id");--> statement-breakpoint
-- Every shop gets the place its stock has been in all along.
--
-- Until now a variant held one number and no location. That number is real
-- stock sitting somewhere, so it becomes a row in a warehouse named for what
-- it is rather than left to be invented later. A shop with no variants gets a
-- warehouse anyway: an empty catalogue still has somewhere to put the first
-- thing it makes.
INSERT INTO "shop"."warehouses" ("organization_id", "name", "slug")
SELECT DISTINCT "organization_id", 'Main', 'main'
FROM "shop"."variants"
ON CONFLICT DO NOTHING;--> statement-breakpoint

-- The count moves with it. Only variants that actually track stock: one that
-- does not is unlimited, and writing a zero for it would turn "always
-- available" into "sold out" on the next read.
INSERT INTO "shop"."stock" ("organization_id", "warehouse_id", "variant_id", "quantity")
SELECT v."organization_id", w."id", v."id", COALESCE(v."stock_qty", 0)
FROM "shop"."variants" v
JOIN "shop"."warehouses" w
  ON w."organization_id" = v."organization_id" AND w."slug" = 'main'
WHERE v."track_stock" = true AND v."stock_qty" IS NOT NULL
ON CONFLICT DO NOTHING;

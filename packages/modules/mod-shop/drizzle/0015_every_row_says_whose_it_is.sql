-- Every shop row now says which organization owns it.
--
-- The column was always there and nothing enforced it. Across the platform
-- 191 tables carried `organization_id` and two had a foreign key for it,
-- both of those Better Auth's own, so deleting an organization left its rows
-- behind everywhere — invisible to the product, because every query filters
-- by organization, and found only by the sweeps that walk every row
-- regardless. In this repository that cost real time: 1,615 stale
-- `scheduling_settings` rows turned a four-second test suite into a
-- fifty-second one, because the reminder job loops each one.
--
-- These tables live in their own Postgres schema and the key points across it
-- at `public.organizations`, which Postgres is happy to do. That is the point
-- of doing it here rather than in code: with the constraint in the database,
-- `DELETE FROM organizations` reaches this module's tables whether or not the
-- module is installed, entitled or loaded. Nothing in application code could
-- promise that.
--
-- The orphans go first, because the constraint will not be created while a
-- row violates it. Deleted here are only rows whose organization no longer
-- exists: no query in the product can reach them, no screen lists them, and
-- no backup taken before this migration loses them.

DELETE FROM "shop"."attributes" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."attributes"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."categories" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."categories"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."customers" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."customers"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."media" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."media"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."product_types" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."product_types"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."products" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."products"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."regions" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."regions"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."settings" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."settings"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."tax_classes" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."tax_classes"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."tax_rates" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."tax_rates"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."variants" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."variants"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."audit_log" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."audit_log"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."checkouts" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."checkouts"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."discounts" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."discounts"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."downloads" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."downloads"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."fulfillments" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."fulfillments"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."order_events" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."order_events"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."orders" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."orders"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."shipping_rates" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."shipping_rates"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."shipping_zones" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."shipping_zones"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."allocations" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."allocations"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."stock" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."stock"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."stock_layers" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."stock_layers"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."stock_moves" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."stock_moves"."organization_id");--> statement-breakpoint
DELETE FROM "shop"."warehouses" WHERE "organization_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."organizations" o WHERE o.id = "shop"."warehouses"."organization_id");--> statement-breakpoint

ALTER TABLE "shop"."attributes" ADD CONSTRAINT "attributes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."categories" ADD CONSTRAINT "categories_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."customers" ADD CONSTRAINT "customers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."media" ADD CONSTRAINT "media_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."product_types" ADD CONSTRAINT "product_types_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."products" ADD CONSTRAINT "products_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."regions" ADD CONSTRAINT "regions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."settings" ADD CONSTRAINT "settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."tax_classes" ADD CONSTRAINT "tax_classes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."tax_rates" ADD CONSTRAINT "tax_rates_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."variants" ADD CONSTRAINT "variants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."audit_log" ADD CONSTRAINT "audit_log_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."checkouts" ADD CONSTRAINT "checkouts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."discounts" ADD CONSTRAINT "discounts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."downloads" ADD CONSTRAINT "downloads_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."fulfillments" ADD CONSTRAINT "fulfillments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."order_events" ADD CONSTRAINT "order_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."orders" ADD CONSTRAINT "orders_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."shipping_rates" ADD CONSTRAINT "shipping_rates_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."shipping_zones" ADD CONSTRAINT "shipping_zones_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."allocations" ADD CONSTRAINT "allocations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."stock" ADD CONSTRAINT "stock_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."stock_layers" ADD CONSTRAINT "stock_layers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."stock_moves" ADD CONSTRAINT "stock_moves_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."warehouses" ADD CONSTRAINT "warehouses_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
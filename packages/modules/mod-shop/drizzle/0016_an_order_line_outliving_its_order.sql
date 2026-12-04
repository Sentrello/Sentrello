-- An order line outliving its order.
--
-- On 2026-09-27 every table here carrying `organization_id` got a key to
-- `organizations` with ON DELETE CASCADE, so closing a business takes its own
-- rows with it. Sixteen tables were passed over, because a child table has no
-- `organization_id` to key: an order line belongs to the order, the order
-- belongs to the business. Having no key to its parent either, it belonged to
-- nothing that a cascade could reach.
--
-- So deleting a business deleted every order and left every line of every
-- order standing — what was sold, at what price, taxed at what rate, pointing
-- at an order id that resolves to nothing. Unreachable by any query, listed on
-- no screen, and invisible to a sweep that walks by organization, because
-- these rows have no organization to walk by. The same held for the baskets
-- and their contents, the products and their options, the variants and their
-- prices, the attributes and their choices, the customers and their sessions,
-- and every pair table between them.
--
-- Nothing in the product noticed, because the routes tidy up by hand: the
-- product delete removes the options, the option values, the variant values
-- and the prices in sequence before it removes the product. What hand-tidying
-- cannot cover is a cascade from above it, which is exactly what deleting an
-- organization is — and it is also one `DELETE` in a console away at any time.
--
-- The orphans go first, because Postgres will not create a constraint while a
-- row violates it. Every row deleted below already points at a parent that
-- does not exist, so nothing reachable is lost: these are rows no screen can
-- show and no query can join. In dependency order, so that a child orphaned by
-- the line above it is caught by the line below.
--
-- What is deliberately NOT keyed, and why:
--
--   order_lines.product_id, order_lines.variant_id — an order is a snapshot.
--   The name, SKU, unit price and tax rate are copied onto the line for this
--   exact reason. A line does not cease to exist because last season's
--   catalogue was tidied, and a cascade here would erase sales history.
--
--   checkout_lines.variant_id — the checkout re-reads every line against the
--   catalogue before anybody pays, so a withdrawn variant is reported to the
--   shopper. Cascading would take the line out of the basket silently.
--
--   product_attribute_values.attribute_id and .value_id — deleting an
--   attribute is already refused with a 409 while any product still says
--   something for it. A cascade would turn that refusal into a quiet erasure
--   of the catalogue's own descriptions.
--
-- Where a pair table has two owners, it gets two keys: product_collections,
-- product_type_attributes, variant_values and warehouse_zones are each
-- meaningless the moment either half goes.
DELETE FROM "shop"."options" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."products" p WHERE p.id = x.product_id);--> statement-breakpoint
DELETE FROM "shop"."option_values" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."options" p WHERE p.id = x.option_id);--> statement-breakpoint
DELETE FROM "shop"."variant_values" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."variants" p WHERE p.id = x.variant_id);--> statement-breakpoint
DELETE FROM "shop"."variant_values" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."option_values" p WHERE p.id = x.option_value_id);--> statement-breakpoint
DELETE FROM "shop"."variant_prices" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."variants" p WHERE p.id = x.variant_id);--> statement-breakpoint
DELETE FROM "shop"."attribute_values" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."attributes" p WHERE p.id = x.attribute_id);--> statement-breakpoint
DELETE FROM "shop"."product_type_attributes" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."product_types" p WHERE p.id = x.product_type_id);--> statement-breakpoint
DELETE FROM "shop"."product_type_attributes" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."attributes" p WHERE p.id = x.attribute_id);--> statement-breakpoint
DELETE FROM "shop"."product_attribute_values" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."products" p WHERE p.id = x.product_id);--> statement-breakpoint
DELETE FROM "shop"."product_collections" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."products" p WHERE p.id = x.product_id);--> statement-breakpoint
DELETE FROM "shop"."product_collections" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."categories" p WHERE p.id = x.collection_id);--> statement-breakpoint
DELETE FROM "shop"."checkout_lines" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."checkouts" p WHERE p.id = x.checkout_id);--> statement-breakpoint
DELETE FROM "shop"."order_lines" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."orders" p WHERE p.id = x.order_id);--> statement-breakpoint
DELETE FROM "shop"."warehouse_zones" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."warehouses" p WHERE p.id = x.warehouse_id);--> statement-breakpoint
DELETE FROM "shop"."warehouse_zones" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."shipping_zones" p WHERE p.id = x.zone_id);--> statement-breakpoint
DELETE FROM "shop"."customer_sessions" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."customers" p WHERE p.id = x.customer_id);--> statement-breakpoint

ALTER TABLE "shop"."attribute_values" ADD CONSTRAINT "attribute_values_attribute_id_attributes_id_fk" FOREIGN KEY ("attribute_id") REFERENCES "shop"."attributes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."customer_sessions" ADD CONSTRAINT "customer_sessions_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "shop"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."option_values" ADD CONSTRAINT "option_values_option_id_options_id_fk" FOREIGN KEY ("option_id") REFERENCES "shop"."options"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."options" ADD CONSTRAINT "options_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "shop"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."product_attribute_values" ADD CONSTRAINT "product_attribute_values_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "shop"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."product_collections" ADD CONSTRAINT "product_collections_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "shop"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."product_collections" ADD CONSTRAINT "product_collections_collection_id_categories_id_fk" FOREIGN KEY ("collection_id") REFERENCES "shop"."categories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."product_type_attributes" ADD CONSTRAINT "product_type_attributes_product_type_id_product_types_id_fk" FOREIGN KEY ("product_type_id") REFERENCES "shop"."product_types"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."product_type_attributes" ADD CONSTRAINT "product_type_attributes_attribute_id_attributes_id_fk" FOREIGN KEY ("attribute_id") REFERENCES "shop"."attributes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."variant_prices" ADD CONSTRAINT "variant_prices_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "shop"."variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."variant_values" ADD CONSTRAINT "variant_values_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "shop"."variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."variant_values" ADD CONSTRAINT "variant_values_option_value_id_option_values_id_fk" FOREIGN KEY ("option_value_id") REFERENCES "shop"."option_values"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."checkout_lines" ADD CONSTRAINT "checkout_lines_checkout_id_checkouts_id_fk" FOREIGN KEY ("checkout_id") REFERENCES "shop"."checkouts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."order_lines" ADD CONSTRAINT "order_lines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "shop"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."warehouse_zones" ADD CONSTRAINT "warehouse_zones_warehouse_id_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "shop"."warehouses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."warehouse_zones" ADD CONSTRAINT "warehouse_zones_zone_id_shipping_zones_id_fk" FOREIGN KEY ("zone_id") REFERENCES "shop"."shipping_zones"("id") ON DELETE cascade ON UPDATE no action;
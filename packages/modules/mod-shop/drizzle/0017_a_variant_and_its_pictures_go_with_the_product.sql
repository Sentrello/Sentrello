-- A variant and its pictures go with the product.
--
-- 0016 keyed sixteen child tables to their parents and passed over four, and
-- the four it missed are the ones the catalogue is actually made of: a
-- product's variants, a product's pictures, and the stock and cost layers
-- that belong to a variant.
--
-- Deleting a product through the route was always safe, because the route
-- removes the options, the option values, the variant values, the prices, the
-- stock, the cost layers, the variants, the collections and the pictures in
-- sequence before it removes the product. That is a cascade written by hand,
-- and it holds for exactly as long as everybody goes through the route.
--
-- What it does not cover is the cascade from above. Closing a business now
-- deletes its products, and until this migration that left every variant of
-- every product standing — with a price, a SKU and a stock count, pointing at
-- a product id that resolves to nothing. Invisible to every screen, because
-- every screen reads a variant through its product. The pictures went the
-- same way, and so did the stock: a count of something that no longer exists,
-- and a FIFO cost layer pricing goods nobody can sell.
--
-- Orphans first, because Postgres will not create a constraint while a row
-- violates it. In dependency order, so a stock row orphaned by the variant
-- deleted above it is caught by the line below. Nothing reachable is lost:
-- every row removed here already points at a parent that is gone.
--
-- Still deliberately unkeyed, and each says so in the schema:
--
--   order_lines.variant_id — an order is a snapshot, and sales history does
--   not end because last season's catalogue was tidied.
--
--   checkout_lines.variant_id — the checkout re-reads every line against the
--   catalogue before anybody pays, so a withdrawn variant is reported to the
--   shopper rather than vanishing from the basket.
--
--   downloads.variant_id — a customer's right to what they bought belongs to
--   the order, for the same reason the order line does.
DELETE FROM "shop"."media" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."products" p WHERE p.id = x.product_id);--> statement-breakpoint
DELETE FROM "shop"."variants" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."products" p WHERE p.id = x.product_id);--> statement-breakpoint
DELETE FROM "shop"."stock" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."variants" p WHERE p.id = x.variant_id);--> statement-breakpoint
DELETE FROM "shop"."stock_layers" x WHERE NOT EXISTS (SELECT 1 FROM "shop"."variants" p WHERE p.id = x.variant_id);--> statement-breakpoint

ALTER TABLE "shop"."media" ADD CONSTRAINT "media_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "shop"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."variants" ADD CONSTRAINT "variants_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "shop"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."stock" ADD CONSTRAINT "stock_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "shop"."variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."stock_layers" ADD CONSTRAINT "stock_layers_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "shop"."variants"("id") ON DELETE cascade ON UPDATE no action;
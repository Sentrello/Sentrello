CREATE SCHEMA "shop";
--> statement-breakpoint
CREATE TABLE "shop"."categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text DEFAULT 'category' NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"parent_id" uuid,
	"image_path" text,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_categories_unique_slug" UNIQUE("organization_id","slug")
);
--> statement-breakpoint
CREATE TABLE "shop"."media" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"path" text NOT NULL,
	"alt" text,
	"width" integer,
	"height" integer,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."option_values" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"option_id" uuid NOT NULL,
	"value" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."options" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_id" uuid NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."product_collections" (
	"product_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	CONSTRAINT "shop_product_collections_unique" UNIQUE("product_id","collection_id")
);
--> statement-breakpoint
CREATE TABLE "shop"."products" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"kind" text DEFAULT 'physical' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"category_id" uuid,
	"tax_class_id" uuid,
	"weight_grams" integer,
	"seo_title" text,
	"seo_description" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_products_unique_slug" UNIQUE("organization_id","slug")
);
--> statement-breakpoint
CREATE TABLE "shop"."regions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"currency" text NOT NULL,
	"countries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"name" text,
	"currency" text DEFAULT 'USD' NOT NULL,
	"prices_include_tax" boolean DEFAULT false NOT NULL,
	"allowed_origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"hosted_storefront" boolean DEFAULT true NOT NULL,
	"order_prefix" text DEFAULT 'S' NOT NULL,
	"notify_email" text,
	"post_to_ledger" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."tax_classes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_tax_classes_unique_name" UNIQUE("organization_id","name")
);
--> statement-breakpoint
CREATE TABLE "shop"."tax_rates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"tax_class_id" uuid NOT NULL,
	"country" text NOT NULL,
	"region" text,
	"rate_bp" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_tax_rates_unique_place" UNIQUE("organization_id","tax_class_id","country","region")
);
--> statement-breakpoint
CREATE TABLE "shop"."variant_prices" (
	"variant_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"price_cents" integer NOT NULL,
	"compare_at_cents" integer,
	CONSTRAINT "shop_variant_prices_unique" UNIQUE("variant_id","currency")
);
--> statement-breakpoint
CREATE TABLE "shop"."variant_values" (
	"variant_id" uuid NOT NULL,
	"option_value_id" uuid NOT NULL,
	CONSTRAINT "shop_variant_values_unique" UNIQUE("variant_id","option_value_id")
);
--> statement-breakpoint
CREATE TABLE "shop"."variants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"name" text,
	"sku" text,
	"price_cents" integer NOT NULL,
	"cost_cents" integer,
	"compare_at_cents" integer,
	"stock_qty" integer,
	"track_stock" boolean DEFAULT true NOT NULL,
	"allow_backorder" boolean DEFAULT false NOT NULL,
	"low_stock_threshold" integer,
	"weight_grams" integer,
	"file_key" text,
	"active" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."checkout_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"checkout_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	CONSTRAINT "shop_checkout_lines_unique_variant" UNIQUE("checkout_id","variant_id")
);
--> statement-breakpoint
CREATE TABLE "shop"."checkouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"token" text NOT NULL,
	"email" text,
	"shipping_address" jsonb,
	"billing_address" jsonb,
	"region_id" uuid,
	"currency" text NOT NULL,
	"shipping_rate_id" uuid,
	"discount_id" uuid,
	"discount_code" text,
	"origin" text,
	"note" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp,
	CONSTRAINT "shop_checkouts_unique_token" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "shop"."discounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"kind" text DEFAULT 'percent' NOT NULL,
	"value" integer NOT NULL,
	"min_subtotal_cents" integer DEFAULT 0 NOT NULL,
	"product_id" uuid,
	"collection_id" uuid,
	"starts_at" timestamp,
	"ends_at" timestamp,
	"max_redemptions" integer,
	"redemptions" integer DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_discounts_unique_code" UNIQUE("organization_id","code")
);
--> statement-breakpoint
CREATE TABLE "shop"."downloads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"order_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"token" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"download_count" integer DEFAULT 0 NOT NULL,
	"max_downloads" integer
);
--> statement-breakpoint
CREATE TABLE "shop"."fulfillments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"order_id" uuid NOT NULL,
	"lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"carrier" text,
	"tracking_number" text,
	"tracking_url" text,
	"notified_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."order_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"order_id" uuid NOT NULL,
	"type" text NOT NULL,
	"body" text,
	"user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."order_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"product_id" uuid,
	"variant_id" uuid,
	"name" text NOT NULL,
	"sku" text,
	"quantity" integer NOT NULL,
	"unit_price_cents" integer NOT NULL,
	"tax_rate_bp" integer DEFAULT 0 NOT NULL,
	"tax_cents" integer DEFAULT 0 NOT NULL,
	"fulfilled_qty" integer DEFAULT 0 NOT NULL,
	"file_key" text
);
--> statement-breakpoint
CREATE TABLE "shop"."orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"number" text NOT NULL,
	"token" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"fulfillment_status" text DEFAULT 'unfulfilled' NOT NULL,
	"email" text,
	"customer_name" text,
	"contact_id" uuid,
	"shipping_address" jsonb,
	"billing_address" jsonb,
	"currency" text NOT NULL,
	"subtotal_cents" integer NOT NULL,
	"shipping_cents" integer DEFAULT 0 NOT NULL,
	"discount_cents" integer DEFAULT 0 NOT NULL,
	"tax_cents" integer DEFAULT 0 NOT NULL,
	"total_cents" integer NOT NULL,
	"paid_cents" integer DEFAULT 0 NOT NULL,
	"refunded_cents" integer DEFAULT 0 NOT NULL,
	"discount_code" text,
	"shipping_name" text,
	"provider" text,
	"provider_reference" text,
	"test_mode" boolean DEFAULT false NOT NULL,
	"note" text,
	"placed_at" timestamp DEFAULT now() NOT NULL,
	"paid_at" timestamp,
	"cancelled_at" timestamp,
	"refunded_at" timestamp,
	CONSTRAINT "shop_orders_unique_number" UNIQUE("organization_id","number"),
	CONSTRAINT "shop_orders_unique_token" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "shop"."payment_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"provider" text NOT NULL,
	"mode" text DEFAULT 'test' NOT NULL,
	"public_key" text,
	"secret_key" text,
	"webhook_secret" text,
	"secret_hint" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_tested_at" timestamp,
	"last_test_ok" boolean,
	"last_test_message" text,
	"account_label" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_payment_accounts_unique" UNIQUE("organization_id","provider","mode")
);
--> statement-breakpoint
CREATE TABLE "shop"."shipping_rates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"zone_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'flat' NOT NULL,
	"price_cents" integer DEFAULT 0 NOT NULL,
	"currency" text,
	"tax_class_id" uuid,
	"min_weight_grams" integer,
	"max_weight_grams" integer,
	"min_order_cents" integer,
	"max_order_cents" integer,
	"min_delivery_days" integer,
	"max_delivery_days" integer,
	"pickup_address" text,
	"active" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."shipping_zones" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"countries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "shop_categories_org_idx" ON "shop"."categories" USING btree ("organization_id","kind");--> statement-breakpoint
CREATE INDEX "shop_media_product_idx" ON "shop"."media" USING btree ("product_id","position");--> statement-breakpoint
CREATE INDEX "shop_option_values_option_idx" ON "shop"."option_values" USING btree ("option_id");--> statement-breakpoint
CREATE INDEX "shop_options_product_idx" ON "shop"."options" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "shop_product_collections_collection_idx" ON "shop"."product_collections" USING btree ("collection_id");--> statement-breakpoint
CREATE INDEX "shop_products_org_idx" ON "shop"."products" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "shop_regions_org_idx" ON "shop"."regions" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_tax_classes_org_idx" ON "shop"."tax_classes" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_tax_rates_org_idx" ON "shop"."tax_rates" USING btree ("organization_id","country");--> statement-breakpoint
CREATE INDEX "shop_variant_values_variant_idx" ON "shop"."variant_values" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "shop_variants_product_idx" ON "shop"."variants" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "shop_variants_org_idx" ON "shop"."variants" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_checkout_lines_checkout_idx" ON "shop"."checkout_lines" USING btree ("checkout_id");--> statement-breakpoint
CREATE INDEX "shop_checkouts_org_idx" ON "shop"."checkouts" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_discounts_org_idx" ON "shop"."discounts" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_downloads_order_idx" ON "shop"."downloads" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "shop_fulfillments_order_idx" ON "shop"."fulfillments" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "shop_order_events_order_idx" ON "shop"."order_events" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "shop_order_lines_order_idx" ON "shop"."order_lines" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "shop_orders_org_idx" ON "shop"."orders" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "shop_payment_accounts_org_idx" ON "shop"."payment_accounts" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_shipping_rates_zone_idx" ON "shop"."shipping_rates" USING btree ("zone_id");--> statement-breakpoint
CREATE INDEX "shop_shipping_zones_org_idx" ON "shop"."shipping_zones" USING btree ("organization_id");
CREATE TABLE "shop"."attribute_values" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"attribute_id" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"swatch" text,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "shop_attribute_values_unique_slug" UNIQUE("attribute_id","slug")
);
--> statement-breakpoint
CREATE TABLE "shop"."attributes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"input_type" text DEFAULT 'dropdown' NOT NULL,
	"unit" text,
	"filterable" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_attributes_unique_slug" UNIQUE("organization_id","slug")
);
--> statement-breakpoint
CREATE TABLE "shop"."product_attribute_values" (
	"product_id" uuid NOT NULL,
	"attribute_id" uuid NOT NULL,
	"value_id" uuid,
	"plain_value" text,
	"position" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop"."product_type_attributes" (
	"product_type_id" uuid NOT NULL,
	"attribute_id" uuid NOT NULL,
	"scope" text DEFAULT 'product' NOT NULL,
	"required" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "shop_product_type_attributes_unique" UNIQUE("product_type_id","attribute_id","scope")
);
--> statement-breakpoint
CREATE TABLE "shop"."product_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"kind" text DEFAULT 'physical' NOT NULL,
	"has_variants" boolean DEFAULT false NOT NULL,
	"tax_class_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_product_types_unique_slug" UNIQUE("organization_id","slug")
);
--> statement-breakpoint
ALTER TABLE "shop"."products" ADD COLUMN "product_type_id" uuid;--> statement-breakpoint
ALTER TABLE "shop"."variants" ADD COLUMN "preorder" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shop"."variants" ADD COLUMN "preorder_ends_at" timestamp;--> statement-breakpoint
ALTER TABLE "shop"."variants" ADD COLUMN "preorder_limit" integer;--> statement-breakpoint
ALTER TABLE "shop"."variants" ADD COLUMN "preorder_sold" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "shop"."variants" ADD COLUMN "preorder_note" text;--> statement-breakpoint
CREATE INDEX "shop_attribute_values_attribute_idx" ON "shop"."attribute_values" USING btree ("attribute_id","position");--> statement-breakpoint
CREATE INDEX "shop_attributes_org_idx" ON "shop"."attributes" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "shop_product_attribute_values_product_idx" ON "shop"."product_attribute_values" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "shop_product_attribute_values_attribute_idx" ON "shop"."product_attribute_values" USING btree ("attribute_id");--> statement-breakpoint
CREATE INDEX "shop_product_type_attributes_type_idx" ON "shop"."product_type_attributes" USING btree ("product_type_id");--> statement-breakpoint
CREATE INDEX "shop_product_types_org_idx" ON "shop"."product_types" USING btree ("organization_id");
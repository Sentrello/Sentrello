ALTER TABLE "shop"."checkout_lines" DROP CONSTRAINT "shop_checkout_lines_unique_variant";--> statement-breakpoint
ALTER TABLE "shop"."checkout_lines" ADD COLUMN "variation_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "shop"."checkout_lines" ADD COLUMN "surcharge_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "shop"."checkout_lines" ADD CONSTRAINT "shop_checkout_lines_unique_variant" UNIQUE("checkout_id","variant_id","variation_key");
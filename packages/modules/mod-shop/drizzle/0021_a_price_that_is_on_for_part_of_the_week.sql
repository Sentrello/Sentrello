CREATE TABLE "shop"."price_window_items" (
	"window_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"price_cents" integer NOT NULL,
	CONSTRAINT "shop_price_window_items_unique" UNIQUE("window_id","variant_id","currency")
);
--> statement-breakpoint
CREATE TABLE "shop"."price_windows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"weekdays" integer[] DEFAULT '{}' NOT NULL,
	"start_minute" integer NOT NULL,
	"end_minute" integer NOT NULL,
	"at_till" boolean DEFAULT true NOT NULL,
	"online" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shop"."price_window_items" ADD CONSTRAINT "price_window_items_window_id_price_windows_id_fk" FOREIGN KEY ("window_id") REFERENCES "shop"."price_windows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."price_window_items" ADD CONSTRAINT "price_window_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "shop"."variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."price_windows" ADD CONSTRAINT "price_windows_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shop_price_window_items_variant_idx" ON "shop"."price_window_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "shop_price_windows_org_idx" ON "shop"."price_windows" USING btree ("organization_id","active");
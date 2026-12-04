CREATE TABLE "shop"."recipe_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"variant_id" uuid NOT NULL,
	"component_variant_id" uuid NOT NULL,
	"quantity" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "shop_recipe_items_once" UNIQUE("variant_id","component_variant_id")
);
--> statement-breakpoint
ALTER TABLE "shop"."recipe_items" ADD CONSTRAINT "recipe_items_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."recipe_items" ADD CONSTRAINT "recipe_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "shop"."variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop"."recipe_items" ADD CONSTRAINT "recipe_items_component_variant_id_variants_id_fk" FOREIGN KEY ("component_variant_id") REFERENCES "shop"."variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shop_recipe_items_variant_idx" ON "shop"."recipe_items" USING btree ("organization_id","variant_id");--> statement-breakpoint
CREATE INDEX "shop_recipe_items_component_idx" ON "shop"."recipe_items" USING btree ("organization_id","component_variant_id");
ALTER TABLE "pos"."settings" ADD COLUMN "tips_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "tip_base" text DEFAULT 'subtotal' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "tip_presets_bp" integer[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "service_charge_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "service_charge_bp" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "service_charge_min_guests" integer;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "service_charge_note" text;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "service_charge_taxable" boolean DEFAULT true NOT NULL;
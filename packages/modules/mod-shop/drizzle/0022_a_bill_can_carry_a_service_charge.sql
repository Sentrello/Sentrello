ALTER TABLE "shop"."checkouts" ADD COLUMN "guests" integer;--> statement-breakpoint
ALTER TABLE "shop"."checkouts" ADD COLUMN "service_charge_bp" integer;--> statement-breakpoint
ALTER TABLE "shop"."checkouts" ADD COLUMN "service_charge_note" text;--> statement-breakpoint
ALTER TABLE "shop"."orders" ADD COLUMN "service_charge_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "shop"."orders" ADD COLUMN "service_charge_note" text;
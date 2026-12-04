ALTER TABLE "shop"."checkouts" ADD COLUMN "rehearsal" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shop"."orders" ADD COLUMN "rehearsal" boolean DEFAULT false NOT NULL;
ALTER TABLE "shop"."customers" ADD COLUMN "email_confirmed_at" timestamp;--> statement-breakpoint
ALTER TABLE "shop"."customers" ADD COLUMN "confirm_token_hash" text;--> statement-breakpoint
ALTER TABLE "shop"."customers" ADD COLUMN "confirm_expires_at" timestamp;--> statement-breakpoint
CREATE INDEX "shop_downloads_token_idx" ON "shop"."downloads" USING btree ("token");
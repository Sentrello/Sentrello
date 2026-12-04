ALTER TABLE "shop"."tax_rates" ADD COLUMN "rate_ppm" integer;--> statement-breakpoint
ALTER TABLE "shop"."order_lines" ADD COLUMN "tax_rate_ppm" integer;--> statement-breakpoint
-- Lossless backfill: a basis point is exactly 100 millionths, so every stored
-- rate reads back as the identical rate, and every order placed before this
-- migration totals to the same cent it always did. Rows written by code that
-- predates the column stay null and are read as rate_bp × 100.
UPDATE "shop"."tax_rates" SET "rate_ppm" = "rate_bp" * 100 WHERE "rate_ppm" IS NULL;--> statement-breakpoint
UPDATE "shop"."order_lines" SET "tax_rate_ppm" = "tax_rate_bp" * 100 WHERE "tax_rate_ppm" IS NULL;

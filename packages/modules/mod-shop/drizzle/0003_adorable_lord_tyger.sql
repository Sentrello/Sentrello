-- IF NOT EXISTS because an instance may already have this column: an earlier
-- pass at selling subscriptions added it, and the column that survives is the
-- one products are actually read through. Adding it twice is an error that
-- stops every later migration in the same run.
ALTER TABLE "shop"."products" ADD COLUMN IF NOT EXISTS "external_checkout_url" text;

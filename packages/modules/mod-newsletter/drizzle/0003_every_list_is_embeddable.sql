-- Every list gets its own embed key and its own allow-list of sites.
--
-- Written by hand because the generated version was
-- `ADD COLUMN "public_key" text NOT NULL` with no default, which fails
-- outright on any instance that already has a list — which is all of them.
-- Add it nullable, fill it, then tighten: the order is the whole point.
ALTER TABLE "newsletter"."lists"
  ADD COLUMN IF NOT EXISTS "public_key" text;--> statement-breakpoint
ALTER TABLE "newsletter"."lists"
  ADD COLUMN IF NOT EXISTS "allowed_origins" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint

-- A key per existing list. `gen_random_uuid()` is evaluated per row rather
-- than once, so these are distinct — which the unique constraint below would
-- otherwise refuse.
UPDATE "newsletter"."lists"
SET "public_key" = replace(gen_random_uuid()::text, '-', '')
WHERE "public_key" IS NULL;--> statement-breakpoint

ALTER TABLE "newsletter"."lists"
  ALTER COLUMN "public_key" SET NOT NULL;--> statement-breakpoint

-- Guarded: re-running a migration should not be the thing that breaks it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'lists_public_key_unique'
  ) THEN
    ALTER TABLE "newsletter"."lists"
      ADD CONSTRAINT "lists_public_key_unique" UNIQUE("public_key");
  END IF;
END $$;

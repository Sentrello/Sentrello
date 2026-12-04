-- The Shop stops keeping its own payment connection.
--
-- A processor is authorised once, on Settings, for the whole business. The
-- Shop had its own table before that was true, and since 0.14.1 the module has
-- copied any rows it still had onto the shared table at every boot. That copy
-- was always meant to be temporary: a table nothing reads is a table somebody
-- eventually edits, believing it matters.
--
-- The carry-over happens here instead, once, so an instance updating from
-- before 0.14.1 still keeps its keys — and then the table goes. Doing it in
-- the migration rather than in code is what makes it safe to delete the code:
-- the last instance to need it gets it on the way past.
--
-- Rows arrive switched off, and organizations that already have a live
-- connection are skipped entirely. Two enabled rows would be two answers to
-- "which keys did that charge use", and the connection somebody chose on
-- Settings is the more recent decision.
INSERT INTO "payment_accounts" (
  "organization_id", "provider", "mode", "public_key", "secret_key",
  "webhook_secret", "secret_hint", "enabled", "last_tested_at", "updated_at"
)
SELECT
  s."organization_id", s."provider", s."mode", s."public_key", s."secret_key",
  s."webhook_secret", s."secret_hint", false, s."last_tested_at", now()
FROM "shop"."payment_accounts" s
WHERE NOT EXISTS (
  SELECT 1 FROM "payment_accounts" p
  WHERE p."organization_id" = s."organization_id" AND p."enabled" = true
)
AND NOT EXISTS (
  SELECT 1 FROM "payment_accounts" p
  WHERE p."organization_id" = s."organization_id"
    AND p."provider" = s."provider"
    AND p."mode" = s."mode"
);
--> statement-breakpoint
DROP TABLE IF EXISTS "shop"."payment_accounts";

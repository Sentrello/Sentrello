-- These tables move out of `public` and into a schema of their own.
--
-- Uninstalling a module has to be one statement against a boundary Postgres
-- enforces — DROP SCHEMA storage CASCADE, plus this module's own
-- migrations table — rather than a hand-kept list of table names that goes
-- stale the first time somebody adds one and forgets. A `document_` prefix
-- reads like a boundary and is not one.
--
-- ALTER TABLE ... SET SCHEMA is metadata only: it moves the table with its
-- indexes, constraints and owned sequences, and rewrites no rows. There are no
-- foreign keys into these tables from outside and none out of them, checked
-- against the live database before this was written.
--
-- One migration, so Postgres runs it in one transaction: every table moves or
-- none does. A half-moved schema would leave the module looking in two places
-- at once, which is the one outcome worth designing against.
--
-- IF EXISTS on each, because a fresh install runs this in the same boot that
-- created them, and running it twice must be harmless.
CREATE SCHEMA IF NOT EXISTS "storage";

ALTER TABLE IF EXISTS "public"."document_folders" SET SCHEMA "storage";
ALTER TABLE IF EXISTS "public"."documents" SET SCHEMA "storage";
ALTER TABLE IF EXISTS "public"."document_shares" SET SCHEMA "storage";
ALTER TABLE IF EXISTS "public"."document_upload_links" SET SCHEMA "storage";
ALTER TABLE IF EXISTS "public"."document_events" SET SCHEMA "storage";
ALTER TABLE IF EXISTS "public"."document_versions" SET SCHEMA "storage";

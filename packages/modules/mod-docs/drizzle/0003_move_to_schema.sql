-- The docs tables move out of `public` and into a schema of their own.
--
-- Uninstalling a module has to be one statement against a boundary Postgres
-- enforces — DROP SCHEMA docs CASCADE, plus this module's own migrations
-- table — rather than a hand-kept list of table names that goes stale the
-- first time somebody adds one and forgets.
--
-- ALTER TABLE ... SET SCHEMA is metadata only: it moves the table with its
-- indexes, constraints and owned sequences, and rewrites no rows. There are no
-- foreign keys into these tables from outside and none out of them, checked
-- against the live database before this was written, so nothing needs
-- rewiring.
--
-- Every statement here is in one migration, so Postgres runs them in one
-- transaction: all five tables move or none do. A half-moved schema is the one
-- outcome worth designing against, because the module's code would then be
-- looking in two places at once.
--
-- IF EXISTS on each, because a fresh install runs this in the same boot that
-- created them and a reinstall must not trip over its own history.
CREATE SCHEMA IF NOT EXISTS "docs";

ALTER TABLE IF EXISTS "public"."doc_sites" SET SCHEMA "docs";
ALTER TABLE IF EXISTS "public"."doc_versions" SET SCHEMA "docs";
ALTER TABLE IF EXISTS "public"."doc_locales" SET SCHEMA "docs";
ALTER TABLE IF EXISTS "public"."doc_categories" SET SCHEMA "docs";
ALTER TABLE IF EXISTS "public"."doc_pages" SET SCHEMA "docs";

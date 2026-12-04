-- A version you can never fill.
--
-- Versioned documentation sets and translations were built in full: the
-- tables, the routes, the version and language dropdowns a reader sees, and
-- the banner that tells somebody arriving on three-year-old pages that they
-- are on three-year-old pages.
--
-- And there was no way to put a page in any of them. The only route into
-- `doc_pages` is the repository sync, and every sync — the button and the
-- schedule both — fetched the default version and the default language and
-- wrote into those. So a business could add "2.0", watch it appear in the
-- dropdown, and never get a single page into it. The same for a language:
-- the settings screen said adding one "lets the repository carry
-- translations", and nothing in the repository could reach it.
--
-- These three columns are the missing half. A version may name its own folder
-- and its own branch, because both conventions are real — some projects keep
-- `docs/v1` and `docs/v2` side by side, others tag a release branch and keep
-- one `docs/`. A language names a folder under whichever of those resolved.
-- All three are null for a site with one version in one language, which reads
-- exactly what it read before.
ALTER TABLE "docs"."doc_locales" ADD COLUMN "repository_path" text;--> statement-breakpoint
ALTER TABLE "docs"."doc_versions" ADD COLUMN "repository_path" text;--> statement-breakpoint
ALTER TABLE "docs"."doc_versions" ADD COLUMN "repository_branch" text;

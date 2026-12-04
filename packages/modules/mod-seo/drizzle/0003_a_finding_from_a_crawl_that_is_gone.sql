-- A finding from a crawl that is gone.
--
-- Every table here carrying `organization_id` got a key to `organizations`
-- with ON DELETE CASCADE on 2026-09-27. `audit_issues` was passed over,
-- because it has no `organization_id` to key: an issue belongs to the audit,
-- and the audit belongs to the business. With no key to the audit either, it
-- belonged to nothing a cascade could reach.
--
-- So closing a business deleted the crawls and left every finding of every
-- crawl standing — a broken link on a page of a site nobody has any more,
-- pointing at an audit id that resolves to nothing. No query reaches them, no
-- screen lists them, and a sweep that walks by organization cannot see them,
-- because they have no organization to walk by. A crawl of a site with real
-- problems writes thousands of these rows.
--
-- The retention job deletes issues by hand when it trims old audits, which is
-- why nothing noticed. What that cannot cover is a cascade from above it, and
-- deleting a business is exactly that.
--
-- The orphans go first: a constraint will not be created while a row violates
-- it. Every row deleted here already points at an audit that does not exist,
-- so nothing anybody can reach is lost.
DELETE FROM "seo"."audit_issues" x WHERE NOT EXISTS (SELECT 1 FROM "seo"."audits" p WHERE p.id = x.audit_id);--> statement-breakpoint

ALTER TABLE "seo"."audit_issues" ADD CONSTRAINT "audit_issues_audit_id_audits_id_fk" FOREIGN KEY ("audit_id") REFERENCES "seo"."audits"("id") ON DELETE cascade ON UPDATE no action;
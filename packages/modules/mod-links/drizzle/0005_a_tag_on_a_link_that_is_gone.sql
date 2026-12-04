-- A tag on a link that is gone.
--
-- `link_tags` is the one table in this module with no `organization_id`, so
-- the sweep that gave every business table a key to `organizations` on
-- 2026-09-27 passed over it. That left it the only table here a deleted
-- business does not take with it: the links cascade, the tags cascade, and
-- the pairs between them stay — rows no query can reach, no screen lists,
-- and no sweep that walks by organization can find.
--
-- Nothing in the product noticed because the routes clean up by hand: the
-- link delete and the tag delete both remove the pairs first. What they
-- cannot cover is a cascade from above them, which is exactly what deleting
-- an organization is.
--
-- The orphans go first, because a constraint will not be created while a row
-- violates it. Deleted here are only pairs whose link or whose tag no longer
-- exists; every one of them is unreachable already.
DELETE FROM "links"."link_tags" lt WHERE NOT EXISTS (SELECT 1 FROM "links"."links" l WHERE l.id = lt.link_id);--> statement-breakpoint
DELETE FROM "links"."link_tags" lt WHERE NOT EXISTS (SELECT 1 FROM "links"."tags" t WHERE t.id = lt.tag_id);--> statement-breakpoint

ALTER TABLE "links"."link_tags" ADD CONSTRAINT "link_tags_link_id_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "links"."links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "links"."link_tags" ADD CONSTRAINT "link_tags_tag_id_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "links"."tags"("id") ON DELETE cascade ON UPDATE no action;

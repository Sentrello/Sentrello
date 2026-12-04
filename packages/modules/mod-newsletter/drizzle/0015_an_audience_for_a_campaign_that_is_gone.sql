-- An audience for a campaign that is gone.
--
-- Every table here carrying `organization_id` got a key to `organizations`
-- with ON DELETE CASCADE on 2026-09-27. `campaign_lists` was passed over,
-- because it has no `organization_id` to key: the pair belongs to the
-- campaign, and the campaign belongs to the business. With no key to the
-- campaign either, it belonged to nothing a cascade could reach.
--
-- So closing a business deleted every campaign and left behind its record of
-- who each one was sent to, pointing at a campaign id that resolves to
-- nothing. Unreachable by any query, shown on no screen, and invisible to a
-- sweep that walks by organization, because these rows have no organization
-- to walk by. The test database held 364 of them.
--
-- Deleting a campaign through the screen never left them, because the route
-- clears the pairs first. A cascade from above the route is what this covers.
--
-- `list_id` is deliberately left unkeyed. A pair is a sent campaign's own
-- record of its audience, and deleting an old list a year later must not
-- rewrite what went out last March. It is also not the orphan problem this
-- migration is about: the campaign is still there to read the row from, so
-- nothing becomes unreachable.
--
-- The orphans go first: a constraint will not be created while a row violates
-- it. Every row deleted here already points at a campaign that does not
-- exist, so nothing anybody can reach is lost.
DELETE FROM "newsletter"."campaign_lists" x WHERE NOT EXISTS (SELECT 1 FROM "newsletter"."campaigns" p WHERE p.id = x.campaign_id);--> statement-breakpoint

ALTER TABLE "newsletter"."campaign_lists" ADD CONSTRAINT "campaign_lists_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "newsletter"."campaigns"("id") ON DELETE cascade ON UPDATE no action;
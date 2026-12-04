-- The old single bounce rule becomes three, one per kind.
--
-- Carried forward rather than dropped on the floor: a business that set
-- "blocklist after 3" chose that, and losing the choice silently on upgrade is
-- worse than the setting being coarse. The old rule becomes the hard-bounce
-- rule, because that is what it was mostly protecting against, and soft
-- bounces get the more patient default they always deserved.
UPDATE "newsletter"."settings"
SET "hard_bounce_action" = CASE
      WHEN "bounce_action" IN ('blocklist', 'delete') THEN "bounce_action"
      ELSE "hard_bounce_action"
    END,
    "hard_bounce_count" = GREATEST(1, LEAST(50, "bounce_threshold")),
    -- "none" meant the business had turned bounce handling off entirely.
    "bounce_processing" = ("bounce_action" <> 'none');--> statement-breakpoint
ALTER TABLE "newsletter"."settings" DROP COLUMN "bounce_action";--> statement-breakpoint
ALTER TABLE "newsletter"."settings" DROP COLUMN "bounce_threshold";
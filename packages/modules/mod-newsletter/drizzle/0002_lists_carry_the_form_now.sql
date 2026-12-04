-- The form stopped being a record and became a view of the lists.
--
-- v0.22.0 shipped a form builder: stored forms with their own fields, keys and
-- submissions. The reference does something simpler and better — it generates
-- HTML from whichever public lists you tick, posting to the subscribe endpoint
-- that already exists. There is nothing to store, so nothing can drift from
-- the lists it describes, which a stored copy of a list's name and opt-in mode
-- eventually does.
--
-- The two tables are dropped rather than kept: they existed for one release,
-- carry no data on any instance, and leaving them would leave the next reader
-- wondering which of two designs is the real one.
--
-- `create_contact` moves onto the list. The form is markup and has nowhere to
-- keep a setting, and "should people on this list be in the book" is a
-- question about the list anyway.
DROP TABLE IF EXISTS "newsletter"."form_submissions" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "newsletter"."forms" CASCADE;--> statement-breakpoint
ALTER TABLE "newsletter"."lists" ADD COLUMN IF NOT EXISTS "tags" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."lists" ADD COLUMN IF NOT EXISTS "archived" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."lists" ADD COLUMN IF NOT EXISTS "create_contact" boolean DEFAULT false NOT NULL;

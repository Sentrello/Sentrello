-- A column called `updated_at` says when the row last changed, or it says
-- nothing.
--
-- Drizzle's `defaultNow()` fires on insert and never again, so an update that
-- does not set the column leaves it describing the insert — and most writers
-- here do not set it. Stamping it by hand is one rule written once per writer,
-- and a writer that forgets does not fail: the row simply claims to be older
-- than it is, which is wrong on a screen that shows it and wrong for anything
-- that asks what changed since.
--
-- So the database does it. A trigger cannot be forgotten by a writer that has
-- not been written yet. Same shape as the core's, in this module's own schema
-- so the module stands alone.
CREATE OR REPLACE FUNCTION "formulas".stamp_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'formulas' AND column_name = 'updated_at'
  LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE ON "formulas".%I '
      'FOR EACH ROW EXECUTE FUNCTION "formulas".stamp_updated_at()',
      t || '_stamp_updated_at', t
    );
  END LOOP;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "mailbox".stamp_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'mailbox' AND column_name = 'updated_at'
  LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE ON "mailbox".%I '
      'FOR EACH ROW EXECUTE FUNCTION "mailbox".stamp_updated_at()',
      t || '_stamp_updated_at', t
    );
  END LOOP;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "workflows".stamp_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'workflows' AND column_name = 'updated_at'
  LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE ON "workflows".%I '
      'FOR EACH ROW EXECUTE FUNCTION "workflows".stamp_updated_at()',
      t || '_stamp_updated_at', t
    );
  END LOOP;
END $$;

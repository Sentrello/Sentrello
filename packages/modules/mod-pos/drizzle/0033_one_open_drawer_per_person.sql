-- One open drawer per person. Created only where nobody already holds two open
-- drawers: an index that cannot be built would fail the migration and with it
-- the whole update, over a duplicate the old race left behind. The route maps
-- a violation to 409 either way.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "pos"."drawers" WHERE "status" = 'open'
    GROUP BY "organization_id", "user_id" HAVING count(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "pos_drawers_one_open" ON "pos"."drawers" USING btree ("organization_id","user_id") WHERE status = 'open';
  ELSE
    RAISE NOTICE 'pos_drawers_one_open not created: somebody holds two open drawers';
  END IF;
END $$;

DROP INDEX "pos"."pos_tips_owed_idx";--> statement-breakpoint
ALTER TABLE "pos"."tip_shares" ADD COLUMN "paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pos"."tip_shares" ADD COLUMN "paid_by" text;--> statement-breakpoint
ALTER TABLE "pos"."tip_shares" ADD COLUMN "paid_drawer_id" uuid;--> statement-breakpoint
CREATE INDEX "pos_tip_shares_owed_idx" ON "pos"."tip_shares" USING btree ("organization_id","paid_to","user_id") WHERE paid_at IS NULL;
--> statement-breakpoint
-- Every tip already handed over, copied onto its own shares.
--
-- Settlement moved from the tip to the share. Without this an instance that
-- had paid tips out would show every one of them owed again the moment it
-- upgraded, and pay them twice.
UPDATE "pos"."tip_shares" AS s
   SET "paid_at" = t."paid_at",
       "paid_by" = t."paid_by",
       "paid_drawer_id" = t."paid_drawer_id"
  FROM "pos"."tips" AS t
 WHERE t."id" = s."tip_id"
   AND t."paid_at" IS NOT NULL;

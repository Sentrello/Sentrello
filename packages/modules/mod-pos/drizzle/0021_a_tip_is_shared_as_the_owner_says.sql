CREATE TABLE "pos"."tip_shares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"tip_id" uuid NOT NULL,
	"paid_to" text NOT NULL,
	"user_id" text,
	"amount_cents" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "tip_shares" jsonb DEFAULT '[{"to":"server","bp":10000}]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."tip_shares" ADD CONSTRAINT "tip_shares_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."tip_shares" ADD CONSTRAINT "tip_shares_tip_id_tips_id_fk" FOREIGN KEY ("tip_id") REFERENCES "pos"."tips"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_tip_shares_tip_idx" ON "pos"."tip_shares" USING btree ("tip_id");--> statement-breakpoint
CREATE INDEX "pos_tip_shares_user_idx" ON "pos"."tip_shares" USING btree ("organization_id","user_id");
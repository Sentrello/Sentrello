CREATE TABLE "pos"."shifts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"terminal_id" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_by" text,
	"note" text
);
--> statement-breakpoint
ALTER TABLE "pos"."shifts" ADD CONSTRAINT "shifts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_shifts_org_idx" ON "pos"."shifts" USING btree ("organization_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pos_shifts_one_open" ON "pos"."shifts" USING btree ("organization_id","user_id") WHERE ended_at IS NULL;
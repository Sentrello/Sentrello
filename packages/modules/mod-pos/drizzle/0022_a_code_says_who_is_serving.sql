CREATE TABLE "pos"."staff_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"code" text,
	"badge" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pos_staff_codes_once" UNIQUE("organization_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "pos"."staff_codes" ADD CONSTRAINT "staff_codes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_staff_codes_org_idx" ON "pos"."staff_codes" USING btree ("organization_id","active");
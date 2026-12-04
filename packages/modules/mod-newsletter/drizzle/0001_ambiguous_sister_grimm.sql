CREATE TABLE "newsletter"."form_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"form_id" uuid NOT NULL,
	"subscriber_id" uuid,
	"values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "newsletter"."forms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"list_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"create_contact" boolean DEFAULT false NOT NULL,
	"redirect_url" text,
	"allowed_origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "forms_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE INDEX "newsletter_form_submissions_org_idx" ON "newsletter"."form_submissions" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "newsletter_form_submissions_form_idx" ON "newsletter"."form_submissions" USING btree ("form_id");--> statement-breakpoint
CREATE INDEX "newsletter_forms_org_idx" ON "newsletter"."forms" USING btree ("organization_id");
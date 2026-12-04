CREATE TABLE "docs"."doc_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"site_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"locale" text DEFAULT 'en' NOT NULL,
	"hash" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "docs"."doc_images" ADD CONSTRAINT "doc_images_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "docs"."doc_images" ADD CONSTRAINT "doc_images_version_id_doc_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "docs"."doc_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "doc_images_hash_idx" ON "docs"."doc_images" USING btree ("version_id","locale","hash");--> statement-breakpoint
CREATE INDEX "doc_images_serve_idx" ON "docs"."doc_images" USING btree ("site_id","hash");--> statement-breakpoint
CREATE INDEX "doc_images_org_idx" ON "docs"."doc_images" USING btree ("organization_id");
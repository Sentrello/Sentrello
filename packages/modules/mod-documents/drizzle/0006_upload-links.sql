CREATE TABLE "document_upload_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"folder_id" uuid,
	"label" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"max_files" integer DEFAULT 100 NOT NULL,
	"max_total_bytes" bigint DEFAULT 1073741824 NOT NULL,
	"file_count" integer DEFAULT 0 NOT NULL,
	"total_bytes" bigint DEFAULT 0 NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "document_upload_links_org_idx" ON "document_upload_links" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_upload_links_token_hash_idx" ON "document_upload_links" USING btree ("token_hash");
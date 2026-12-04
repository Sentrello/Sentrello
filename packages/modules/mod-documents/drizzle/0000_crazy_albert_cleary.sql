CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"file_key" text NOT NULL,
	"mime_type" text,
	"size_bytes" integer,
	"category" text DEFAULT 'other' NOT NULL,
	"expires_on" timestamp,
	"contact_id" uuid,
	"notes" text,
	"uploaded_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "documents_org_idx" ON "documents" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "documents_org_expiry_idx" ON "documents" USING btree ("organization_id","expires_on");
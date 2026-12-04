ALTER TABLE "document_shares" ADD COLUMN "mode" text DEFAULT 'download' NOT NULL;--> statement-breakpoint
ALTER TABLE "document_shares" ADD COLUMN "max_downloads" integer;
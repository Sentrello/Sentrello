ALTER TABLE "doc_sites" ADD COLUMN "repository" text;--> statement-breakpoint
ALTER TABLE "doc_sites" ADD COLUMN "repository_branch" text DEFAULT 'main' NOT NULL;--> statement-breakpoint
ALTER TABLE "doc_sites" ADD COLUMN "repository_path" text DEFAULT 'docs' NOT NULL;--> statement-breakpoint
ALTER TABLE "doc_sites" ADD COLUMN "repository_token" text;--> statement-breakpoint
ALTER TABLE "doc_sites" ADD COLUMN "last_sync_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "doc_sites" ADD COLUMN "last_sync_status" text;--> statement-breakpoint
ALTER TABLE "doc_sites" ADD COLUMN "last_sync_message" text;--> statement-breakpoint
ALTER TABLE "doc_sites" ADD COLUMN "last_sync_problems" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "doc_sites" ADD COLUMN "auto_sync" boolean DEFAULT true NOT NULL;
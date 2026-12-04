CREATE SCHEMA "trash";
--> statement-breakpoint
CREATE TABLE "trash"."records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"entity" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"label" text,
	"payload" jsonb,
	"related" jsonb,
	"deleted_at" timestamp NOT NULL,
	"deleted_by" text,
	"expires_at" timestamp NOT NULL,
	"restored_at" timestamp,
	"restored_by" text,
	"purged_at" timestamp,
	"purged_for" text,
	CONSTRAINT "trash_records_event_once" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE INDEX "trash_records_org_idx" ON "trash"."records" USING btree ("organization_id","deleted_at");
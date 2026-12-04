CREATE TABLE "newsletter"."segments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "newsletter_segments_unique_name" UNIQUE("organization_id","name")
);
--> statement-breakpoint
ALTER TABLE "newsletter"."campaigns" ADD COLUMN "segment_id" uuid;--> statement-breakpoint
CREATE INDEX "newsletter_segments_org_idx" ON "newsletter"."segments" USING btree ("organization_id");
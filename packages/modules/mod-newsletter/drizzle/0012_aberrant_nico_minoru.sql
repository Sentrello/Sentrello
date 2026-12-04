CREATE TABLE "newsletter"."privacy_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"confirmed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "newsletter_privacy_requests_unique_hash" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE INDEX "newsletter_privacy_requests_subscriber_idx" ON "newsletter"."privacy_requests" USING btree ("subscriber_id");
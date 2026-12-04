CREATE TABLE "scheduling_private_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"service_id" uuid NOT NULL,
	"token" text NOT NULL,
	"label" text,
	"expires_at" timestamp,
	"max_uses" integer,
	"used_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "scheduling_private_links_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE INDEX "scheduling_private_links_service_idx" ON "scheduling_private_links" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX "scheduling_private_links_org_idx" ON "scheduling_private_links" USING btree ("organization_id");
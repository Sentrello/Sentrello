CREATE SCHEMA "links";
--> statement-breakpoint
CREATE TABLE "links"."clicks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"link_id" uuid NOT NULL,
	"at" timestamp DEFAULT now() NOT NULL,
	"click_id" text NOT NULL,
	"visitor_hash" text,
	"visitor_ip" text,
	"country" text,
	"region" text,
	"city" text,
	"device" text,
	"browser" text,
	"os" text,
	"referer" text,
	"referer_url" text,
	"trigger" text DEFAULT 'link' NOT NULL,
	"variant_url" text,
	CONSTRAINT "clicks_click_id" UNIQUE("click_id")
);
--> statement-breakpoint
CREATE TABLE "links"."customers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"external_id" text NOT NULL,
	"name" text,
	"email" text,
	"click_id" text,
	"link_id" uuid,
	"contact_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "customers_external" UNIQUE("organization_id","external_id")
);
--> statement-breakpoint
CREATE TABLE "links"."domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"host" text NOT NULL,
	"verify_token" text NOT NULL,
	"verified_at" timestamp,
	"root_url" text,
	"not_found_url" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "domains_host" UNIQUE("host")
);
--> statement-breakpoint
CREATE TABLE "links"."events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"link_id" uuid,
	"customer_id" uuid,
	"click_id" text,
	"event_name" text NOT NULL,
	"amount_cents" integer,
	"currency" text,
	"external_id" text,
	"metadata" jsonb,
	"at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "events_external" UNIQUE("organization_id","kind","external_id")
);
--> statement-breakpoint
CREATE TABLE "links"."folders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "links"."links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"domain_id" uuid,
	"key" text NOT NULL,
	"url" text NOT NULL,
	"folder_id" uuid,
	"comment" text,
	"archived_at" timestamp,
	"external_id" text,
	"expires_at" timestamp,
	"expired_url" text,
	"password" text,
	"cloak" boolean DEFAULT false NOT NULL,
	"indexable" boolean DEFAULT false NOT NULL,
	"ios_url" text,
	"android_url" text,
	"geo" jsonb,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_term" text,
	"utm_content" text,
	"preview_title" text,
	"preview_description" text,
	"preview_image_url" text,
	"test_variants" jsonb,
	"test_started_at" timestamp,
	"test_ends_at" timestamp,
	"track_conversion" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "links_domain_key" UNIQUE("domain_id","key")
);
--> statement-breakpoint
CREATE TABLE "links"."link_tags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"link_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	CONSTRAINT "link_tags_pair" UNIQUE("link_id","tag_id")
);
--> statement-breakpoint
CREATE TABLE "links"."settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"tracking_key" text,
	"visitor_window_days" integer DEFAULT 30 NOT NULL,
	"store_addresses" boolean DEFAULT false NOT NULL,
	"address_retention_days" integer DEFAULT 30 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "links"."tags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"color" text DEFAULT '#94a3b8' NOT NULL,
	CONSTRAINT "tags_org_name" UNIQUE("organization_id","name")
);
--> statement-breakpoint
CREATE TABLE "links"."visitor_salts" (
	"window" text PRIMARY KEY NOT NULL,
	"salt" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "clicks_link_idx" ON "links"."clicks" USING btree ("link_id","at");--> statement-breakpoint
CREATE INDEX "clicks_org_idx" ON "links"."clicks" USING btree ("organization_id","at");--> statement-breakpoint
CREATE INDEX "customers_org_idx" ON "links"."customers" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "domains_org_idx" ON "links"."domains" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "events_org_idx" ON "links"."events" USING btree ("organization_id","at");--> statement-breakpoint
CREATE INDEX "events_link_idx" ON "links"."events" USING btree ("link_id","at");--> statement-breakpoint
CREATE INDEX "folders_org_idx" ON "links"."folders" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "links_org_idx" ON "links"."links" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "links_external_idx" ON "links"."links" USING btree ("organization_id","external_id");--> statement-breakpoint
CREATE INDEX "link_tags_link_idx" ON "links"."link_tags" USING btree ("link_id");--> statement-breakpoint
CREATE INDEX "tags_org_idx" ON "links"."tags" USING btree ("organization_id");--> statement-breakpoint
-- Added by hand, because Drizzle cannot express it and the product is wrong
-- without it: `links_domain_key` above is UNIQUE(domain_id, key), and Postgres
-- treats two NULLs as distinct. A link on this instance's own host has no
-- domain row, so without this a business could create `/l/spring` twice and
-- whichever the query happened to return first would win the redirect.
CREATE UNIQUE INDEX "links_instance_key" ON "links"."links" ("key") WHERE "domain_id" IS NULL;

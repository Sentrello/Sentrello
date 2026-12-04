CREATE SCHEMA "newsletter";
--> statement-breakpoint
CREATE TABLE "newsletter"."bounces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"campaign_id" uuid,
	"kind" text DEFAULT 'soft' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"detail" text,
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "newsletter"."campaign_clicks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"campaign_id" uuid NOT NULL,
	"subscriber_id" uuid,
	"url" text NOT NULL,
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "newsletter"."campaign_lists" (
	"campaign_id" uuid NOT NULL,
	"list_id" uuid NOT NULL,
	CONSTRAINT "newsletter_campaign_lists_unique" UNIQUE("campaign_id","list_id")
);
--> statement-breakpoint
CREATE TABLE "newsletter"."campaign_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"campaign_id" uuid NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"sent_at" timestamp,
	"error" text,
	CONSTRAINT "newsletter_messages_unique" UNIQUE("campaign_id","subscriber_id")
);
--> statement-breakpoint
CREATE TABLE "newsletter"."campaign_views" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"campaign_id" uuid NOT NULL,
	"subscriber_id" uuid,
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "newsletter"."campaigns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"subject" text NOT NULL,
	"from_name" text,
	"from_email" text,
	"template_id" uuid,
	"body_html" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"send_at" timestamp,
	"started_at" timestamp,
	"finished_at" timestamp,
	"to_send" integer DEFAULT 0 NOT NULL,
	"sent" integer DEFAULT 0 NOT NULL,
	"archive" boolean DEFAULT false NOT NULL,
	"archive_slug" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "newsletter_campaigns_unique_slug" UNIQUE("archive_slug")
);
--> statement-breakpoint
CREATE TABLE "newsletter"."lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"visibility" text DEFAULT 'private' NOT NULL,
	"optin" text DEFAULT 'single' NOT NULL,
	"tag" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "newsletter_lists_unique_name" UNIQUE("organization_id","name")
);
--> statement-breakpoint
CREATE TABLE "newsletter"."settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"from_name" text,
	"from_email" text,
	"business_address" text,
	"track_views" boolean DEFAULT true NOT NULL,
	"track_clicks" boolean DEFAULT true NOT NULL,
	"identify_tracking" boolean DEFAULT true NOT NULL,
	"archive_enabled" boolean DEFAULT false NOT NULL,
	"bounce_action" text DEFAULT 'none' NOT NULL,
	"bounce_threshold" integer DEFAULT 3 NOT NULL,
	"batch_size" integer DEFAULT 100 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "newsletter"."subscribers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"status" text DEFAULT 'enabled' NOT NULL,
	"attribs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"contact_id" uuid,
	"token" text NOT NULL,
	"unsubscribed_reason" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "newsletter_subscribers_unique_email" UNIQUE("organization_id","email"),
	CONSTRAINT "newsletter_subscribers_unique_token" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "newsletter"."subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"list_id" uuid NOT NULL,
	"status" text DEFAULT 'unconfirmed' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "newsletter_subs_unique" UNIQUE("subscriber_id","list_id")
);
--> statement-breakpoint
CREATE TABLE "newsletter"."templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'campaign' NOT NULL,
	"header" text,
	"footer" text,
	"accent_color" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "newsletter_bounces_subscriber_idx" ON "newsletter"."bounces" USING btree ("subscriber_id");--> statement-breakpoint
CREATE INDEX "newsletter_clicks_campaign_idx" ON "newsletter"."campaign_clicks" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "newsletter_messages_campaign_idx" ON "newsletter"."campaign_messages" USING btree ("campaign_id","status");--> statement-breakpoint
CREATE INDEX "newsletter_views_campaign_idx" ON "newsletter"."campaign_views" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "newsletter_campaigns_org_idx" ON "newsletter"."campaigns" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "newsletter_lists_org_idx" ON "newsletter"."lists" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "newsletter_subscribers_org_idx" ON "newsletter"."subscribers" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "newsletter_subs_list_idx" ON "newsletter"."subscriptions" USING btree ("list_id","status");--> statement-breakpoint
CREATE INDEX "newsletter_subs_subscriber_idx" ON "newsletter"."subscriptions" USING btree ("subscriber_id");--> statement-breakpoint
CREATE INDEX "newsletter_templates_org_idx" ON "newsletter"."templates" USING btree ("organization_id");
CREATE SCHEMA "seo";
--> statement-breakpoint
CREATE TABLE "seo"."ai_mentions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"prompt_id" uuid NOT NULL,
	"model" text NOT NULL,
	"checked_at" timestamp DEFAULT now() NOT NULL,
	"mentioned" boolean DEFAULT false NOT NULL,
	"position" integer,
	"citations" jsonb,
	"answer" text
);
--> statement-breakpoint
CREATE TABLE "seo"."ai_prompts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"prompt" text NOT NULL,
	"brand" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ai_prompts_project_prompt" UNIQUE("project_id","prompt")
);
--> statement-breakpoint
CREATE TABLE "seo"."audit_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"audit_id" uuid NOT NULL,
	"url" text NOT NULL,
	"code" text NOT NULL,
	"severity" text NOT NULL,
	"detail" text
);
--> statement-breakpoint
CREATE TABLE "seo"."audits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"reference" text,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	"max_pages" integer DEFAULT 100 NOT NULL,
	"crawled_pages" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"warnings" integer DEFAULT 0 NOT NULL,
	"notices" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "seo"."backlink_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"taken_at" timestamp DEFAULT now() NOT NULL,
	"backlinks" integer DEFAULT 0 NOT NULL,
	"referring_domains" integer DEFAULT 0 NOT NULL,
	"domain_rank" integer,
	"followed_share_bp" integer
);
--> statement-breakpoint
CREATE TABLE "seo"."keywords" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"keyword" text NOT NULL,
	"tracked" boolean DEFAULT false NOT NULL,
	"cadence" text DEFAULT 'weekly' NOT NULL,
	"volume" integer,
	"difficulty" integer,
	"cpc_micros" integer,
	"intent" text,
	"tag" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "keywords_project_keyword" UNIQUE("project_id","keyword")
);
--> statement-breakpoint
CREATE TABLE "seo"."projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"domain" text NOT NULL,
	"contact_id" uuid,
	"location" text,
	"language" text,
	"device" text DEFAULT 'desktop' NOT NULL,
	"archived_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "projects_org_domain" UNIQUE("organization_id","domain","name")
);
--> statement-breakpoint
CREATE TABLE "seo"."rankings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"keyword_id" uuid NOT NULL,
	"checked_at" timestamp DEFAULT now() NOT NULL,
	"position" integer,
	"url" text,
	"kind" text,
	"top_results" jsonb
);
--> statement-breakpoint
CREATE TABLE "seo"."reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"title" text NOT NULL,
	"from_date" timestamp NOT NULL,
	"to_date" timestamp NOT NULL,
	"content" jsonb,
	"share_token" text,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "reports_share_token" UNIQUE("share_token")
);
--> statement-breakpoint
CREATE TABLE "seo"."settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"source" text DEFAULT 'cloud' NOT NULL,
	"provider_login" text,
	"provider_password" text,
	"verified_at" timestamp,
	"default_location" text DEFAULT 'United States' NOT NULL,
	"default_language" text DEFAULT 'en' NOT NULL,
	"monthly_cap_micros" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seo"."usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid,
	"at" timestamp DEFAULT now() NOT NULL,
	"operation" text NOT NULL,
	"cost_micros" integer DEFAULT 0 NOT NULL,
	"source" text NOT NULL,
	"detail" text
);
--> statement-breakpoint
CREATE INDEX "ai_mentions_prompt_idx" ON "seo"."ai_mentions" USING btree ("prompt_id","checked_at");--> statement-breakpoint
CREATE INDEX "ai_prompts_project_idx" ON "seo"."ai_prompts" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "audit_issues_audit_idx" ON "seo"."audit_issues" USING btree ("audit_id","severity");--> statement-breakpoint
CREATE INDEX "audits_project_idx" ON "seo"."audits" USING btree ("project_id","started_at");--> statement-breakpoint
CREATE INDEX "backlink_snapshots_project_idx" ON "seo"."backlink_snapshots" USING btree ("project_id","taken_at");--> statement-breakpoint
CREATE INDEX "keywords_project_idx" ON "seo"."keywords" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "keywords_tracked_idx" ON "seo"."keywords" USING btree ("tracked");--> statement-breakpoint
CREATE INDEX "projects_org_idx" ON "seo"."projects" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "rankings_keyword_idx" ON "seo"."rankings" USING btree ("keyword_id","checked_at");--> statement-breakpoint
CREATE INDEX "rankings_org_idx" ON "seo"."rankings" USING btree ("organization_id","checked_at");--> statement-breakpoint
CREATE INDEX "reports_project_idx" ON "seo"."reports" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "usage_org_idx" ON "seo"."usage" USING btree ("organization_id","at");--> statement-breakpoint
CREATE INDEX "usage_project_idx" ON "seo"."usage" USING btree ("project_id","at");
CREATE TABLE "doc_categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"site_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"locale" text DEFAULT 'en' NOT NULL,
	"label" text NOT NULL,
	"slug" text NOT NULL,
	"parent_id" uuid,
	"position" integer DEFAULT 0 NOT NULL,
	"collapsed" boolean DEFAULT true NOT NULL,
	"collapsible" boolean DEFAULT true NOT NULL,
	"link_type" text DEFAULT 'none' NOT NULL,
	"link_page_id" uuid,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "doc_locales" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"site_id" uuid NOT NULL,
	"code" text NOT NULL,
	"label" text NOT NULL,
	"direction" text DEFAULT 'ltr' NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "doc_pages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"site_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"locale" text DEFAULT 'en' NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"sidebar_label" text,
	"description" text,
	"body" text DEFAULT '' NOT NULL,
	"category_id" uuid,
	"position" integer DEFAULT 0 NOT NULL,
	"draft" boolean DEFAULT false NOT NULL,
	"unlisted" boolean DEFAULT false NOT NULL,
	"tags" text[] DEFAULT '{}' NOT NULL,
	"keywords" text[] DEFAULT '{}' NOT NULL,
	"image" text,
	"hide_table_of_contents" boolean DEFAULT false NOT NULL,
	"toc_min_heading" integer DEFAULT 2 NOT NULL,
	"toc_max_heading" integer DEFAULT 3 NOT NULL,
	"last_updated_at" timestamp with time zone,
	"last_updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "doc_sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"title" text NOT NULL,
	"tagline" text,
	"logo_url" text,
	"favicon_url" text,
	"hostname" text,
	"base_path" text DEFAULT '/docs' NOT NULL,
	"navbar" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"footer" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"footer_copyright" text,
	"footer_style" text DEFAULT 'dark' NOT NULL,
	"announcement" jsonb,
	"default_color_mode" text DEFAULT 'light' NOT NULL,
	"color_mode_switch" boolean DEFAULT true NOT NULL,
	"respect_prefers_color_scheme" boolean DEFAULT true NOT NULL,
	"primary_color" text DEFAULT '#2e8555' NOT NULL,
	"sidebar_hideable" boolean DEFAULT false NOT NULL,
	"sidebar_auto_collapse" boolean DEFAULT false NOT NULL,
	"show_breadcrumbs" boolean DEFAULT true NOT NULL,
	"show_last_updated" boolean DEFAULT true NOT NULL,
	"edit_url_template" text,
	"indexable" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "doc_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"site_id" uuid NOT NULL,
	"label" text NOT NULL,
	"slug" text NOT NULL,
	"banner" text DEFAULT 'none' NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"is_current" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "doc_categories_tree_idx" ON "doc_categories" USING btree ("version_id","locale","parent_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "doc_locales_code_idx" ON "doc_locales" USING btree ("site_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "doc_pages_slug_idx" ON "doc_pages" USING btree ("version_id","locale","slug");--> statement-breakpoint
CREATE INDEX "doc_pages_sidebar_idx" ON "doc_pages" USING btree ("version_id","locale","category_id","position");--> statement-breakpoint
CREATE INDEX "doc_pages_org_idx" ON "doc_pages" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "doc_sites_org_idx" ON "doc_sites" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "doc_versions_slug_idx" ON "doc_versions" USING btree ("site_id","slug");--> statement-breakpoint
CREATE INDEX "doc_versions_site_idx" ON "doc_versions" USING btree ("site_id","position");
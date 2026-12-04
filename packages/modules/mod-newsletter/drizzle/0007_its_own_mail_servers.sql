CREATE TABLE "newsletter"."smtp_servers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"name" text,
	"host" text NOT NULL,
	"port" integer DEFAULT 587 NOT NULL,
	"auth_protocol" text DEFAULT 'plain' NOT NULL,
	"username" text,
	"password" text,
	"helo_host" text,
	"tls" text DEFAULT 'starttls' NOT NULL,
	"skip_tls_verify" boolean DEFAULT false NOT NULL,
	"max_connections" integer DEFAULT 10 NOT NULL,
	"idle_timeout_seconds" integer DEFAULT 15 NOT NULL,
	"wait_timeout_seconds" integer DEFAULT 5 NOT NULL,
	"retries" integer DEFAULT 2 NOT NULL,
	"retry_delay_seconds" integer DEFAULT 5 NOT NULL,
	"from_addresses" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"custom_headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "newsletter_smtp_org_idx" ON "newsletter"."smtp_servers" USING btree ("organization_id");
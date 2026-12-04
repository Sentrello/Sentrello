ALTER TABLE "newsletter"."settings" ADD COLUMN "bounce_processing" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "soft_bounce_count" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "soft_bounce_action" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "hard_bounce_count" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "hard_bounce_action" text DEFAULT 'blocklist' NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "complaint_count" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "complaint_action" text DEFAULT 'blocklist' NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "list_unsubscribe_header" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "allow_preferences" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "allow_blocklisting" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "allow_export" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "allow_wipe" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "record_optin_ip" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "domain_blocklist" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "domain_allowlist" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "notify_emails" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "message_rate" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."settings" ADD COLUMN "max_errors" integer DEFAULT 100 NOT NULL;
ALTER TABLE "seo"."settings" ADD COLUMN "agent_key" text;--> statement-breakpoint
ALTER TABLE "seo"."settings" ADD COLUMN "agent_key_issued_at" timestamp;--> statement-breakpoint
ALTER TABLE "seo"."settings" ADD COLUMN "agent_may_spend" boolean DEFAULT false NOT NULL;
CREATE SCHEMA "mailbox";
--> statement-breakpoint
CREATE TABLE "mailbox"."apps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"provider" text NOT NULL,
	"mode" text DEFAULT 'test' NOT NULL,
	"client_id" text,
	"client_secret" text,
	"secret_hint" text,
	"tenant" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_tested_at" timestamp,
	"last_test_ok" boolean,
	"last_test_message" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_apps_unique" UNIQUE("organization_id","provider","mode")
);
--> statement-breakpoint
CREATE TABLE "mailbox"."connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"address" text,
	"label" text,
	"access_token" text,
	"refresh_token" text,
	"expires_at" timestamp,
	"state" text,
	"visibility" text DEFAULT 'metadata' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"last_error" text,
	"last_error_at" timestamp,
	"last_synced_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mailbox"."entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"contact_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"thread_id" text,
	"direction" text,
	"address" text,
	"subject" text,
	"occurred_at" timestamp NOT NULL,
	"ends_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_entries_once" UNIQUE("connection_id","external_id","contact_id")
);
--> statement-breakpoint
CREATE INDEX "mailbox_apps_org_idx" ON "mailbox"."apps" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "mailbox_connections_org_idx" ON "mailbox"."connections" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "mailbox_connections_due_idx" ON "mailbox"."connections" USING btree ("enabled","last_synced_at");--> statement-breakpoint
CREATE INDEX "mailbox_entries_contact_idx" ON "mailbox"."entries" USING btree ("organization_id","contact_id","occurred_at");
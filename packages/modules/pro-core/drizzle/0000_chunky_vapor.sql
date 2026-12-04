CREATE SCHEMA "workflows";
--> statement-breakpoint
CREATE TABLE "workflows"."definitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"live_version_id" uuid,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflows"."run_steps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"detail" text,
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflows"."runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"definition_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"event_id" uuid,
	"status" text DEFAULT 'running' NOT NULL,
	"context" jsonb NOT NULL,
	"resume_at" integer DEFAULT 0 NOT NULL,
	"wake_at" timestamp,
	"detail" text,
	"depth" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	CONSTRAINT "workflow_runs_once_per_event" UNIQUE("version_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "workflows"."versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"definition_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"trigger" jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"published_at" timestamp,
	"published_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_versions_unique" UNIQUE("definition_id","version")
);
--> statement-breakpoint
CREATE INDEX "workflow_definitions_org_idx" ON "workflows"."definitions" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "workflow_run_steps_run_idx" ON "workflows"."run_steps" USING btree ("run_id","position");--> statement-breakpoint
CREATE INDEX "workflow_runs_org_idx" ON "workflows"."runs" USING btree ("organization_id","started_at");--> statement-breakpoint
CREATE INDEX "workflow_runs_definition_idx" ON "workflows"."runs" USING btree ("definition_id","started_at");--> statement-breakpoint
CREATE INDEX "workflow_runs_waiting_idx" ON "workflows"."runs" USING btree ("status","wake_at");--> statement-breakpoint
CREATE INDEX "workflow_versions_definition_idx" ON "workflows"."versions" USING btree ("definition_id","version");
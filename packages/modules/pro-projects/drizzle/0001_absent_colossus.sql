CREATE TABLE "projects"."project_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"template_project_id" uuid NOT NULL,
	"every_months" integer,
	"every_weeks" integer,
	"next_on" date NOT NULL,
	"paused_at" timestamp,
	"last_run_on" date,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "project_schedules_due_idx" ON "projects"."project_schedules" USING btree ("next_on");--> statement-breakpoint
CREATE INDEX "project_schedules_org_idx" ON "projects"."project_schedules" USING btree ("organization_id");
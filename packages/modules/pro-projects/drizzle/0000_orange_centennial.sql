CREATE SCHEMA "projects";
--> statement-breakpoint
CREATE TABLE "projects"."board_columns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"view_id" uuid NOT NULL,
	"label" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"task_ids" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects"."budgets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"priced_on" date NOT NULL,
	"planned_labour_cents" integer DEFAULT 0 NOT NULL,
	"planned_unit_cents" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects"."budget_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"budget_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"user_id" text,
	"cost_type_id" uuid,
	"quantity" integer NOT NULL,
	"amount_cents" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects"."cost_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid,
	"cost_type_id" uuid NOT NULL,
	"user_id" text,
	"spent_on" date NOT NULL,
	"units_milli" integer NOT NULL,
	"cost_cents" integer NOT NULL,
	"charge_cents" integer NOT NULL,
	"comment" text,
	"billable" boolean DEFAULT true NOT NULL,
	"invoice_line_id" uuid,
	"journal_entry_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects"."cost_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"unit" text DEFAULT 'unit' NOT NULL,
	"unit_cost_cents" integer DEFAULT 0 NOT NULL,
	"unit_charge_cents" integer DEFAULT 0 NOT NULL,
	"account_id" uuid,
	"archived_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects"."hourly_rates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"valid_from" date NOT NULL,
	"cost_cents" integer NOT NULL,
	"charge_cents" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "hourly_rates_unq" UNIQUE("organization_id","user_id","valid_from")
);
--> statement-breakpoint
CREATE TABLE "projects"."projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"key" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'on_track' NOT NULL,
	"status_note" text,
	"parent_id" uuid,
	"starts_on" date,
	"ends_on" date,
	"contact_id" uuid,
	"company_id" uuid,
	"class_id" uuid,
	"is_template" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp,
	"custom_values" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "projects_key_unq" UNIQUE("organization_id","key")
);
--> statement-breakpoint
CREATE TABLE "projects"."project_shares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"token" text NOT NULL,
	"show_money" boolean DEFAULT false NOT NULL,
	"revoked_at" timestamp,
	"last_viewed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "project_shares_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "projects"."saved_views" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid,
	"name" text NOT NULL,
	"display" text DEFAULT 'list' NOT NULL,
	"group_by" text,
	"filters" jsonb,
	"owner_id" text,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects"."tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"subject" text NOT NULL,
	"description" text,
	"type" text DEFAULT 'task' NOT NULL,
	"status_id" uuid,
	"priority" integer DEFAULT 2 NOT NULL,
	"assignee_id" text,
	"parent_id" uuid,
	"position" integer DEFAULT 0 NOT NULL,
	"starts_on" date,
	"ends_on" date,
	"duration_days" integer,
	"scheduling" text DEFAULT 'manual' NOT NULL,
	"estimate_minutes" integer,
	"percent_complete" integer DEFAULT 0 NOT NULL,
	"billable" boolean DEFAULT true NOT NULL,
	"custom_values" jsonb,
	"closed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "tasks_number_unq" UNIQUE("organization_id","project_id","number")
);
--> statement-breakpoint
CREATE TABLE "projects"."task_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"user_id" text,
	"kind" text NOT NULL,
	"body" text,
	"changes" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects"."task_relations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"from_task_id" uuid NOT NULL,
	"to_task_id" uuid NOT NULL,
	"lag_days" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_relations_unq" UNIQUE("organization_id","kind","from_task_id","to_task_id")
);
--> statement-breakpoint
CREATE TABLE "projects"."task_statuses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"label" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"is_closed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects"."task_watchers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_watchers_unq" UNIQUE("organization_id","task_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "projects"."time_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid,
	"user_id" text NOT NULL,
	"spent_on" date NOT NULL,
	"minutes" integer NOT NULL,
	"comment" text,
	"billable" boolean DEFAULT true NOT NULL,
	"cost_cents" integer,
	"charge_cents" integer,
	"invoice_line_id" uuid,
	"journal_entry_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects"."working_days" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"weekdays" jsonb NOT NULL,
	"holidays" jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "board_columns_view_idx" ON "projects"."board_columns" USING btree ("organization_id","view_id");--> statement-breakpoint
CREATE INDEX "budgets_project_idx" ON "projects"."budgets" USING btree ("organization_id","project_id");--> statement-breakpoint
CREATE INDEX "budget_lines_budget_idx" ON "projects"."budget_lines" USING btree ("organization_id","budget_id");--> statement-breakpoint
CREATE INDEX "cost_entries_project_idx" ON "projects"."cost_entries" USING btree ("organization_id","project_id","spent_on");--> statement-breakpoint
CREATE INDEX "cost_entries_task_idx" ON "projects"."cost_entries" USING btree ("organization_id","task_id");--> statement-breakpoint
CREATE INDEX "cost_types_org_idx" ON "projects"."cost_types" USING btree ("organization_id","archived_at");--> statement-breakpoint
CREATE INDEX "hourly_rates_user_idx" ON "projects"."hourly_rates" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "projects_org_idx" ON "projects"."projects" USING btree ("organization_id","archived_at");--> statement-breakpoint
CREATE INDEX "projects_parent_idx" ON "projects"."projects" USING btree ("organization_id","parent_id");--> statement-breakpoint
CREATE INDEX "projects_contact_idx" ON "projects"."projects" USING btree ("organization_id","contact_id");--> statement-breakpoint
CREATE INDEX "projects_company_idx" ON "projects"."projects" USING btree ("organization_id","company_id");--> statement-breakpoint
CREATE INDEX "project_shares_project_idx" ON "projects"."project_shares" USING btree ("organization_id","project_id");--> statement-breakpoint
CREATE INDEX "saved_views_project_idx" ON "projects"."saved_views" USING btree ("organization_id","project_id");--> statement-breakpoint
CREATE INDEX "tasks_project_idx" ON "projects"."tasks" USING btree ("organization_id","project_id");--> statement-breakpoint
CREATE INDEX "tasks_assignee_idx" ON "projects"."tasks" USING btree ("organization_id","assignee_id");--> statement-breakpoint
CREATE INDEX "tasks_parent_idx" ON "projects"."tasks" USING btree ("organization_id","parent_id");--> statement-breakpoint
CREATE INDEX "tasks_status_idx" ON "projects"."tasks" USING btree ("organization_id","status_id");--> statement-breakpoint
CREATE INDEX "tasks_dates_idx" ON "projects"."tasks" USING btree ("organization_id","starts_on","ends_on");--> statement-breakpoint
CREATE INDEX "task_activity_task_idx" ON "projects"."task_activity" USING btree ("organization_id","task_id","created_at");--> statement-breakpoint
CREATE INDEX "task_relations_from_idx" ON "projects"."task_relations" USING btree ("organization_id","from_task_id");--> statement-breakpoint
CREATE INDEX "task_relations_to_idx" ON "projects"."task_relations" USING btree ("organization_id","to_task_id");--> statement-breakpoint
CREATE INDEX "task_statuses_project_idx" ON "projects"."task_statuses" USING btree ("organization_id","project_id");--> statement-breakpoint
CREATE INDEX "task_watchers_task_idx" ON "projects"."task_watchers" USING btree ("organization_id","task_id");--> statement-breakpoint
CREATE INDEX "time_entries_project_idx" ON "projects"."time_entries" USING btree ("organization_id","project_id","spent_on");--> statement-breakpoint
CREATE INDEX "time_entries_task_idx" ON "projects"."time_entries" USING btree ("organization_id","task_id");--> statement-breakpoint
CREATE INDEX "time_entries_user_idx" ON "projects"."time_entries" USING btree ("organization_id","user_id","spent_on");--> statement-breakpoint
CREATE INDEX "time_entries_billable_idx" ON "projects"."time_entries" USING btree ("organization_id","project_id","invoice_line_id");
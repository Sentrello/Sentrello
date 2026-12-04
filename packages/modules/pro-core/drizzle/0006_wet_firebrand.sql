CREATE TABLE "workflows"."settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"detail_days" integer DEFAULT 90 NOT NULL,
	"summary_days" integer DEFAULT 730 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "workflow_runs_finished_idx" ON "workflows"."runs" USING btree ("organization_id","finished_at");
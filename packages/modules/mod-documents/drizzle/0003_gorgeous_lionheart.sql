CREATE TABLE "document_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"document_id" uuid NOT NULL,
	"document_name" text NOT NULL,
	"action" text NOT NULL,
	"actor_id" text,
	"actor_name" text,
	"detail" jsonb,
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "document_events_org_at_idx" ON "document_events" USING btree ("organization_id","at");--> statement-breakpoint
CREATE INDEX "document_events_org_doc_idx" ON "document_events" USING btree ("organization_id","document_id");
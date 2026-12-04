CREATE TABLE "pos"."operations" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"ticket_id" uuid,
	"result" jsonb,
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "pos_operations_org_idx" ON "pos"."operations" USING btree ("organization_id");
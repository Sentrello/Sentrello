CREATE SCHEMA "formulas";
--> statement-breakpoint
CREATE TABLE "formulas"."fields" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"subject" text NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"result" text DEFAULT 'whole' NOT NULL,
	"expression" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "formula_fields_key" UNIQUE("organization_id","subject","key")
);
--> statement-breakpoint
CREATE INDEX "formula_fields_org_idx" ON "formulas"."fields" USING btree ("organization_id","subject");
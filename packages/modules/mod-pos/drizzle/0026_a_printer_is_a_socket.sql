CREATE TABLE "pos"."printers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"label" text NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 9100 NOT NULL,
	"role" text DEFAULT 'receipt' NOT NULL,
	"drawer_pin" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_ok_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pos_printers_label" UNIQUE("organization_id","label")
);
--> statement-breakpoint
ALTER TABLE "pos"."terminals" ADD COLUMN "receipt_printer_id" uuid;--> statement-breakpoint
ALTER TABLE "pos"."printers" ADD CONSTRAINT "printers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos"."terminals" ADD CONSTRAINT "terminals_receipt_printer_id_printers_id_fk" FOREIGN KEY ("receipt_printer_id") REFERENCES "pos"."printers"("id") ON DELETE set null ON UPDATE no action;
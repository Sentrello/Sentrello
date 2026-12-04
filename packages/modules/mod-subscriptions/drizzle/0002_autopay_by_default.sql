CREATE TABLE "subscriptions"."autopay_opt_outs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"ref_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "autopay_opt_outs_uniq" UNIQUE("kind","ref_id")
);
--> statement-breakpoint
CREATE TABLE "subscriptions"."cards_on_file" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"contact_id" uuid NOT NULL,
	"provider" text DEFAULT 'stripe' NOT NULL,
	"mode" text NOT NULL,
	"customer_ref" text NOT NULL,
	"method_ref" text NOT NULL,
	"brand" text,
	"last4" text,
	"exp_month" integer,
	"exp_year" integer,
	"consented_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cards_on_file_contact_mode_uniq" UNIQUE("contact_id","mode")
);
--> statement-breakpoint
CREATE TABLE "subscriptions"."charge_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"profile_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"attempt_key" text NOT NULL,
	"state" text DEFAULT 'charging' NOT NULL,
	"reference" text,
	"amount_cents" integer NOT NULL,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"settled_at" timestamp,
	CONSTRAINT "charge_attempts_invoice_key_uniq" UNIQUE("invoice_id","attempt_key")
);
--> statement-breakpoint
CREATE INDEX "autopay_opt_outs_org_idx" ON "subscriptions"."autopay_opt_outs" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "cards_on_file_org_idx" ON "subscriptions"."cards_on_file" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "charge_attempts_org_idx" ON "subscriptions"."charge_attempts" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "charge_attempts_invoice_idx" ON "subscriptions"."charge_attempts" USING btree ("invoice_id");
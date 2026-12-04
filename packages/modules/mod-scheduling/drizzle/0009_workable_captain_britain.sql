ALTER TABLE "scheduling_services" ADD COLUMN "payment_mode" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduling_services" ADD COLUMN "tax_definition_id" uuid;
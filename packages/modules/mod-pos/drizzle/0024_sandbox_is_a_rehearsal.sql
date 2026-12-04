ALTER TABLE "pos"."drawers" ADD COLUMN "sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."settings" ADD COLUMN "sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos"."tickets" ADD COLUMN "sandbox" boolean DEFAULT false NOT NULL;
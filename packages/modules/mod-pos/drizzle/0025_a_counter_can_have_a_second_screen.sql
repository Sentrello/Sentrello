ALTER TABLE "pos"."terminals" ADD COLUMN "display_token" text;--> statement-breakpoint
ALTER TABLE "pos"."terminals" ADD CONSTRAINT "pos_terminals_display" UNIQUE("display_token");
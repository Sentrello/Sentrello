-- Two things a run could not say about itself.
--
-- When it last woke. A run whose process died stays "running" for ever, and
-- the sweep can only tell it from a busy one by when it last moved; just after
-- a wait, the newest step line is the wait's own, days old.
--
-- Which call started it. A provider that did not hear back sends the same
-- webhook again with the same Idempotency-Key, and the second delivery has to
-- find the first run rather than start another.
--
-- Both nullable and both added, so the release before this one reads the
-- table exactly as it did.
ALTER TABLE "workflows"."runs" ADD COLUMN "resumed_at" timestamp;--> statement-breakpoint
ALTER TABLE "workflows"."runs" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
CREATE INDEX "workflow_runs_idempotency_idx" ON "workflows"."runs" USING btree ("definition_id","idempotency_key");
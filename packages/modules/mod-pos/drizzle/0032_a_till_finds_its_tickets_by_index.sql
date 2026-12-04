CREATE INDEX "pos_tickets_terminal_status_idx" ON "pos"."tickets" USING btree ("organization_id","terminal_id","status","closed_at");--> statement-breakpoint
CREATE INDEX "pos_tickets_terminal_opened_idx" ON "pos"."tickets" USING btree ("organization_id","terminal_id","opened_at");--> statement-breakpoint
CREATE INDEX "pos_tickets_drawer_idx" ON "pos"."tickets" USING btree ("drawer_id");--> statement-breakpoint
CREATE INDEX "pos_tickets_server_idx" ON "pos"."tickets" USING btree ("organization_id","server_id","closed_at");--> statement-breakpoint
CREATE INDEX "pos_tickets_awaiting_close_idx" ON "pos"."tickets" USING btree ("organization_id") WHERE "pos"."tickets"."awaiting_close";
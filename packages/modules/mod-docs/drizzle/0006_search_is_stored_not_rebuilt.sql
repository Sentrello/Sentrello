ALTER TABLE "docs"."doc_pages" ADD COLUMN "search" "tsvector" GENERATED ALWAYS AS (
        setweight(to_tsvector('english', "docs"."doc_pages"."title"), 'A') ||
        setweight(to_tsvector('english', coalesce("docs"."doc_pages"."description", '')), 'B') ||
        setweight(to_tsvector('english', "docs"."doc_pages"."body"), 'C')) STORED;--> statement-breakpoint
CREATE INDEX "doc_pages_search_idx" ON "docs"."doc_pages" USING gin ("search");
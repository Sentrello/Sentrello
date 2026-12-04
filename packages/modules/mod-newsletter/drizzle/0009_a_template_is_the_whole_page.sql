ALTER TABLE "newsletter"."templates" ADD COLUMN "body" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "newsletter"."templates" ADD COLUMN "subject" text;--> statement-breakpoint
-- Every letterhead becomes the page it used to decorate.
--
-- A template was a header, a footer and an accent colour, which the sender
-- pasted into a fixed wrapper. That wrapper is written out here once per row,
-- so what somebody built still sends exactly as it did — and is now an HTML
-- document they can open and change.
--
-- `{{ content }}` is where the campaign's own body goes. The old code put the
-- body between the header and the rule; so does this.
UPDATE "newsletter"."templates" SET "body" =
  '<!doctype html><html><head><meta charset="utf-8">' ||
  '<meta name="viewport" content="width=device-width,initial-scale=1">' ||
  '<title>{{ subject }}</title></head>' ||
  '<body style="margin:0;padding:24px;background:#f6f7f9;' ||
  'font:16px/1.6 system-ui,-apple-system,sans-serif;color:#1a1a1a">' ||
  '<div style="max-width:38rem;margin:0 auto;background:#fff;border-radius:8px;padding:28px">' ||
  '<div style="border-top:4px solid ' ||
  COALESCE(NULLIF("accent_color", ''), '#1d4ed8') ||
  ';margin:-28px -28px 20px;border-radius:8px 8px 0 0"></div>' ||
  COALESCE("header", '') ||
  '{{ content }}' ||
  '<hr style="border:0;border-top:1px solid #e4e4e7;margin:24px 0">' ||
  COALESCE("footer", '') ||
  '</div></body></html>'
WHERE "body" = '';

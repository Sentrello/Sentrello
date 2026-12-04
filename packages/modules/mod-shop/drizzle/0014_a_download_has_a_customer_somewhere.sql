-- Where the customer is, for a sale with nothing to post.
--
-- A basket of downloads deliberately asks for no delivery address, so nothing
-- resolved a place, the place of supply came back empty and the tax came out
-- zero. That is wrong in two of the four markets this product sells into: VAT
-- on a digital supply to a consumer is due where the customer is, from the
-- first sale, in the EU and in the UK alike.
--
-- Two evidence columns on the basket, four on the order. All nullable or
-- defaulted, so nothing already placed changes by a cent.
ALTER TABLE "shop"."checkouts" ADD COLUMN "ip_country" text;--> statement-breakpoint
ALTER TABLE "shop"."checkouts" ADD COLUMN "place_confirmed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shop"."orders" ADD COLUMN "tax_country" text;--> statement-breakpoint
ALTER TABLE "shop"."orders" ADD COLUMN "tax_region" text;--> statement-breakpoint
ALTER TABLE "shop"."orders" ADD COLUMN "tax_basis" text;--> statement-breakpoint
ALTER TABLE "shop"."orders" ADD COLUMN "tax_evidence" jsonb;
--> statement-breakpoint
-- Every order that was posted somewhere was taxed at its delivery address, and
-- the column now says so out loud rather than leaving it to be re-derived.
-- Counter sales and downloads stay null: neither can be placed from a row that
-- never recorded a place, and a guess written into a tax record is worse than
-- a gap somebody can see.
UPDATE "shop"."orders"
   SET "tax_country" = "shipping_address"->>'country',
       "tax_region"  = "shipping_address"->>'region',
       "tax_basis"   = 'delivery'
 WHERE "shipping_address"->>'country' IS NOT NULL;

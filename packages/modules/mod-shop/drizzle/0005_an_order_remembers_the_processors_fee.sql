-- An order remembers what the processor kept.
--
-- Zero also means "never reported": Stripe creates the balance transaction
-- asynchronously, so a webhook arriving promptly finds no fee to read. Both
-- cases post the sale the same way, so neither is distinguished here.
ALTER TABLE "shop"."orders" ADD COLUMN "fee_cents" integer DEFAULT 0 NOT NULL;

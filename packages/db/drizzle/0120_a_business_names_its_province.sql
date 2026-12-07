-- The business's state or province. In the US and Canada a country alone
-- cannot say what a counter sale is taxed at: Montreal is GST and QST,
-- Calgary GST alone. Empty on every business already here, which the till
-- asks about rather than charging the country's rate.
ALTER TABLE "organizations" ADD COLUMN "region" text;

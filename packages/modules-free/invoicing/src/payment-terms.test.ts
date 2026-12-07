import { expect, test } from "bun:test";
import { DEFAULT_PAYMENT_TERMS, paymentTermsFor } from "./catalogue";

/*
 * "Net 30" is American shorthand; a customer in York reads "30 days". The
 * days are the same either way, since they are what sets the due date.
 */
test("the starting terms are written the way the business's market writes them", () => {
  expect(paymentTermsFor("US")).toEqual(DEFAULT_PAYMENT_TERMS);
  expect(paymentTermsFor(null)).toEqual(DEFAULT_PAYMENT_TERMS);
  const uk = paymentTermsFor("GB");
  expect(uk.map((t) => t.label)).toEqual([
    "Due on receipt",
    "7 days",
    "14 days",
    "30 days",
    "60 days",
  ]);
  expect(uk.map((t) => t.days)).toEqual(
    DEFAULT_PAYMENT_TERMS.map((t) => t.days),
  );
});

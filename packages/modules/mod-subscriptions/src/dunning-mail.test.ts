import { expect, test } from "bun:test";
import {
  cardRequestEmail,
  finalNoticeEmail,
  paymentFailedEmail,
  paymentRetryEmail,
} from "./dunning-mail";

/**
 * A dunning letter chases money that did not arrive, and the one-off card
 * request has a single job — get a card on file. Neither is where a cheerful
 * "see everything you have with us" belongs, and unlike the renewal receipt
 * in `autopay.test.ts`, none of these templates were changed to carry it.
 * Plain assertions rather than a proof of intent, but they fail the day
 * somebody's next edit adds it back in by habit.
 */

const letter = {
  businessName: "Meadow Gym",
  planName: "Monthly membership",
  invoiceNumber: "SUB-0001",
  amountCents: 2_500,
  currency: "USD",
  payUrl: "https://gym.example.test/portal/tok123",
};

test("none of the dunning letters mention the unified account page", () => {
  const letters = [
    paymentFailedEmail({ ...letter, nextTryOn: new Date("2027-01-01") }),
    paymentRetryEmail({ ...letter, nextTryOn: new Date("2027-01-08") }),
    paymentRetryEmail({ ...letter, nextTryOn: null }),
    finalNoticeEmail(letter),
  ];
  for (const mail of letters) {
    expect(mail.html).not.toContain("everything you have with us");
    expect(mail.html).not.toContain("/account/");
  }
});

test("the card request stays a single, focused ask", () => {
  const mail = cardRequestEmail({
    businessName: "Meadow Gym",
    planName: "Monthly membership",
    setupUrl: "https://gym.example.test/portal/tok123/autopay",
  });
  expect(mail.html).toContain("Save a card");
  expect(mail.html).not.toContain("everything you have with us");
  expect(mail.html).not.toContain("/account/");
});

test("a letter is written in the seller's convention, on the seller's clock", () => {
  // 01:30 UTC on 2 January is still the 1st in New York.
  const nextTryOn = new Date("2027-01-02T01:30:00Z");
  const us = paymentFailedEmail({
    ...letter,
    locale: "en-US",
    zone: "America/New_York",
    nextTryOn,
  });
  expect(us.html).toContain("$25.00");
  expect(us.html).toContain("January 1, 2027");

  const canadian = paymentFailedEmail({
    ...letter,
    currency: "CAD",
    locale: "en-CA",
    zone: "America/Toronto",
    nextTryOn,
  });
  expect(canadian.html).toContain("$25.00");
  expect(canadian.html).not.toContain("CA$");

  const french = paymentFailedEmail({
    ...letter,
    amountCents: 129_900,
    currency: "EUR",
    locale: "fr-FR",
    zone: "Europe/Paris",
    nextTryOn,
  });
  expect(french.html).not.toContain("€1,299.00");
  expect(french.html).toMatch(/1\s299,00\s€/);
  expect(french.html).toContain("2 janvier 2027");
});

import { expect, test } from "bun:test";
import { priceCost, settleUsage } from "./usage-pricing";

/**
 * What a period comes to once the plan's own terms are applied.
 *
 * The tiers have their own tests in `usage-tiers.test.ts`. These are the three
 * things that run afterwards and decide whether a period is invoiced at all — the
 * allowance, the cent and the floor — each of them simple alone and all three
 * together the place a usage bill goes quietly wrong.
 */

// ---------------------------------------------------------------------------
// A meter whose readings know their own price
// ---------------------------------------------------------------------------

/**
 * A resold service: the price is not ours to work out.
 *
 * Forty endpoints at forty prices cannot be a tier table, and forty meters is
 * not a price list. So each reading arrives carrying what it cost, and the
 * period is the sum — in millionths, because a call can cost a fraction of a
 * penny and a thousand of them have to add up to what was actually spent.
 */
test("a cost meter is the sum of what the readings cost", () => {
  const priced = priceCost([
    { quantity: 1, amountMicros: 840 },
    { quantity: 1, amountMicros: 840 },
    { quantity: 3, amountMicros: 12_600 },
  ]);
  expect(priced.quantity).toBe(5);
  expect(priced.amountMicros).toBe(14_280);
});

test("a cost reading that is not whole millionths is refused", () => {
  expect(() => priceCost([{ quantity: 1, amountMicros: 1.5 }])).toThrow(
    /whole number of millionths/,
  );
  expect(() => priceCost([{ quantity: 1, amountMicros: -1 }])).toThrow(
    /not negative/,
  );
});

// ---------------------------------------------------------------------------
// Settling: the allowance, the cent, and the floor
// ---------------------------------------------------------------------------

const settle = (over: Partial<Parameters<typeof settleUsage>[0]> = {}) =>
  settleUsage({
    amountMicros: 0,
    carriedMicros: 0,
    includedMicros: 0,
    minimumCents: 0,
    carryExhausted: false,
    ...over,
  });

/** Ten dollars included, and £12.34 of use: a dollar and a bit to pay. */
test("the allowance comes off before anything else", () => {
  const s = settle({ amountMicros: 11_234_000, includedMicros: 10_000_000 });
  expect(s.bill).toBe(true);
  expect(s.amountCents).toBe(123); // 1,234,000 millionths = 123.4 cents
  expect(s.remainderMicros).toBe(4_000);
});

test("inside the allowance there is nothing to pay, and it says so", () => {
  const s = settle({ amountMicros: 4_000_000, includedMicros: 10_000_000 });
  expect(s.bill).toBe(false);
  expect(s.amountCents).toBe(0);
  expect(s.says).toContain("includes");
});

/**
 * The fraction of a cent is carried, not dropped.
 *
 * Dropping it loses part of every period's charge, always in the same
 * direction, on exactly the meters that record millions of small amounts. What
 * is billed plus what is still owed has to equal what was recorded.
 */
test("the sub-cent part is carried onto the next charge", () => {
  const first = settle({ amountMicros: 25_678 });
  expect(first.amountCents).toBe(2);
  expect(first.remainderMicros).toBe(5_678);

  // Next period: the remainder is in the total, so nothing is lost.
  const second = settle({ amountMicros: 25_678, carriedMicros: 5_678 });
  expect(second.amountCents).toBe(3);
  expect(second.remainderMicros).toBe(1_356);
  // Billed plus owed equals charged, across both periods.
  expect(
    first.amountCents * 10_000 +
      second.amountCents * 10_000 +
      second.remainderMicros,
  ).toBe(25_678 * 2);
});

/**
 * Under the floor, nothing is invoiced and nothing is claimed.
 *
 * Card fees on a forty-cent charge cost more than the charge collects. The carry
 * needs no bookkeeping: an unclaimed window does not move, so the next period
 * covers both — which is why nothing is reported as a remainder here. Reporting
 * one as well would count the same millionths twice.
 */
test("under the minimum it carries, and carries the whole amount", () => {
  const s = settle({ amountMicros: 400_000, minimumCents: 500 });
  expect(s.bill).toBe(false);
  expect(s.amountCents).toBe(0);
  expect(s.remainderMicros).toBe(0);
  expect(s.says).toContain("carries");
});

test("on the minimum exactly, it bills", () => {
  const s = settle({ amountMicros: 5_000_000, minimumCents: 500 });
  expect(s.bill).toBe(true);
  expect(s.amountCents).toBe(500);
});

/** Carried as long as the plan allows, it bills whatever it amounts to. */
test("a carry that has run out of patience bills under the minimum", () => {
  const s = settle({
    amountMicros: 400_000,
    minimumCents: 500,
    carryExhausted: true,
  });
  expect(s.bill).toBe(true);
  expect(s.amountCents).toBe(40);
  expect(s.says).toContain("whatever it comes to");
});

/** Nothing at all is nothing to pay, and not a carry. */
test("a period with no usage bills nothing and carries nothing", () => {
  const s = settle({ minimumCents: 500 });
  expect(s.bill).toBe(false);
  expect(s.remainderMicros).toBe(0);
  expect(s.says).toContain("Nothing used");
});

/**
 * And the allowance is taken before the floor, not after.
 *
 * The other order makes a business that used nothing past its allowance look
 * like one with a tiny balance to carry — so a meter with a $10 allowance and a
 * $5 floor would carry a few cents every month for ever and bill it in the
 * fourth, on a customer who owes nothing.
 */
test("an allowance that covers everything does not leave a carry", () => {
  const s = settle({
    amountMicros: 9_999_999,
    includedMicros: 10_000_000,
    minimumCents: 500,
  });
  expect(s.bill).toBe(false);
  expect(s.says).toContain("includes");
  expect(s.says).not.toContain("carries");
});

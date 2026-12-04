import { expect, test } from "bun:test";
import {
  asPercent,
  serviceCharge,
  sharesAddUp,
  splitGratuity,
  tipSuggestions,
} from "./gratuity";

/**
 * Tips and service charges, which are two different things, and the money that
 * has to come out even either way.
 *
 * No database and no clock in any of this: what goes wrong with a gratuity is
 * the base a percentage is taken on, the threshold a party has to reach, and the
 * cent that disappears when three people share ten pounds.
 */

const US_STYLE = {
  enabled: true,
  base: "subtotal" as const,
  presetsBp: [1800, 2000, 2500],
};

test("a suggestion is a percentage of the base the owner chose", () => {
  const bill = { subtotalCents: 10_000, totalCents: 10_900 };

  expect(tipSuggestions(US_STYLE, bill)).toEqual([
    { bp: 1800, cents: 1800 },
    { bp: 2000, cents: 2000 },
    { bp: 2500, cents: 2500 },
  ]);

  // The same bill, suggested on the total: nearly two dollars more at 20%,
  // which is why the receipt has to say which was used.
  const onTotal = tipSuggestions({ ...US_STYLE, base: "total" }, bill);
  expect(onTotal).toEqual([
    { bp: 1800, cents: 1962 },
    { bp: 2000, cents: 2180 },
    { bp: 2500, cents: 2725 },
  ]);
});

/**
 * Off is the default, and it is a market decision.
 *
 * Tipping is woven into eating out in the United States and barely exists in the
 * United Kingdom. A till that assumed American habits would be wrong for two of
 * the four markets this product sells in.
 */
test("a business that does not take tips is never asked about them", () => {
  expect(
    tipSuggestions(
      { ...US_STYLE, enabled: false },
      {
        subtotalCents: 10_000,
        totalCents: 10_900,
      },
    ),
  ).toEqual([]);
});

test("asking without suggesting is a real answer", () => {
  expect(
    tipSuggestions(
      { ...US_STYLE, presetsBp: [] },
      {
        subtotalCents: 10_000,
        totalCents: 10_900,
      },
    ),
  ).toEqual([]);
});

/** A refund is not an occasion for a suggestion. */
test("nothing is suggested on a bill of nothing", () => {
  expect(tipSuggestions(US_STYLE, { subtotalCents: 0, totalCents: 0 })).toEqual(
    [],
  );
  expect(
    tipSuggestions(US_STYLE, { subtotalCents: -500, totalCents: -500 }),
  ).toEqual([]);
});

/** Rounded to the cent, not to a tidy number nobody agreed to. */
test("a suggestion is the arithmetic, not a round figure", () => {
  // 18% of 21.50 is 3.87, and a till offering 4.00 has invented 13 cents.
  expect(
    tipSuggestions(
      { ...US_STYLE, presetsBp: [1800] },
      {
        subtotalCents: 2150,
        totalCents: 2300,
      },
    ),
  ).toEqual([{ bp: 1800, cents: 387 }]);
});

const PARTY_OF_SIX = {
  enabled: true,
  bp: 1800,
  minGuests: 6,
  note: "An 18% service charge is added to parties of six or more.",
  taxable: true,
};

test("a large party is charged and a small one is not", () => {
  expect(
    serviceCharge(PARTY_OF_SIX, { subtotalCents: 20_000, guests: 6 }),
  ).toEqual({
    cents: 3600,
    note: PARTY_OF_SIX.note,
    taxable: true,
  });
  expect(
    serviceCharge(PARTY_OF_SIX, { subtotalCents: 20_000, guests: 5 }),
  ).toBeNull();
});

/**
 * A party nobody counted is not a large party.
 *
 * `guests` is null on a counter sale and on any bill where nobody entered a
 * number. Reading that as "big enough" puts an automatic gratuity on a coffee,
 * which is the case the disclosure was never written for.
 */
test("a bill with no party size is not treated as a big one", () => {
  expect(
    serviceCharge(PARTY_OF_SIX, { subtotalCents: 20_000, guests: null }),
  ).toBeNull();
});

/**
 * No disclosure, no charge.
 *
 * In Colorado a required service fee is lawful only if it was clearly and
 * transparently disclosed in advance. The product cannot read a menu, so it
 * refuses to apply a charge the business has not put into words — the one check
 * it can actually make.
 */
test("a charge nobody disclosed is not applied", () => {
  expect(
    serviceCharge(
      { ...PARTY_OF_SIX, note: null },
      {
        subtotalCents: 20_000,
        guests: 8,
      },
    ),
  ).toBeNull();
  expect(
    serviceCharge(
      { ...PARTY_OF_SIX, note: "   " },
      {
        subtotalCents: 20_000,
        guests: 8,
      },
    ),
  ).toBeNull();
});

/**
 * Null rather than zero when none applies.
 *
 * A line reading "Service charge $0.00" tells a customer a charge was
 * considered and an auditor that one was made.
 */
test("no charge is nothing, not zero", () => {
  expect(
    serviceCharge(
      { ...PARTY_OF_SIX, enabled: false },
      {
        subtotalCents: 20_000,
        guests: 8,
      },
    ),
  ).toBeNull();
  expect(
    serviceCharge(
      { ...PARTY_OF_SIX, bp: 0 },
      {
        subtotalCents: 20_000,
        guests: 8,
      },
    ),
  ).toBeNull();
});

/** Shares are a pool, and a pool that does not total the whole is a bug. */
test("shares have to add up before they can be used", () => {
  expect(sharesAddUp([{ to: "server", bp: 10_000 }])).toBe(true);
  expect(
    sharesAddUp([
      { to: "server", bp: 7000 },
      { to: "bar", bp: 2000 },
      { to: "kitchen", bp: 1000 },
    ]),
  ).toBe(true);

  expect(sharesAddUp([{ to: "server", bp: 9999 }])).toBe(false);
  expect(
    sharesAddUp([
      { to: "server", bp: 8000 },
      { to: "bar", bp: 3000 },
    ]),
  ).toBe(false);
  expect(sharesAddUp([])).toBe(false);
  expect(
    sharesAddUp([
      { to: "server", bp: 11_000 },
      { to: "bar", bp: -1000 },
    ]),
  ).toBe(false);
});

/**
 * The cent that disappears when three people share ten pounds.
 *
 * A third each is 3.33, 3.33 and 3.34 — not 3.33 three times, which leaves a
 * penny in the pool for ever and a payout that does not match what was taken.
 * Each share is the difference of two cumulative allocations, which is the same
 * rule as the drawer's cash share and a refund's relief.
 */
test("a split loses nothing, however it falls", () => {
  const thirds = [
    { to: "server" as const, bp: 3333 },
    { to: "bar" as const, bp: 3333 },
    { to: "kitchen" as const, bp: 3334 },
  ];
  const split = splitGratuity(1000, thirds);
  expect(split.reduce((n, s) => n + s.cents, 0)).toBe(1000);

  // And over every amount a bill plausibly lands on, not just a tidy one.
  for (let cents = 1; cents <= 500; cents += 1) {
    const parts = splitGratuity(cents, thirds);
    expect(parts.reduce((n, s) => n + s.cents, 0)).toBe(cents);
  }
});

test("the ordinary case: most to the server, some to the bar", () => {
  expect(
    splitGratuity(2000, [
      { to: "server", bp: 7500 },
      { to: "bar", bp: 2500 },
    ]),
  ).toEqual([
    { to: "server", cents: 1500 },
    { to: "bar", cents: 500 },
  ]);
});

test("a pool that does not add up is refused rather than paid out wrong", () => {
  expect(() => splitGratuity(1000, [{ to: "server", bp: 9000 }])).toThrow();
});

test("a percentage reads the way somebody wrote it", () => {
  expect(asPercent(1800)).toBe("18%");
  expect(asPercent(2000)).toBe("20%");
  expect(asPercent(1850)).toBe("18.5%");
});

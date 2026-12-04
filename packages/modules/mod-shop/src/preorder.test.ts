import { expect, test } from "bun:test";
import { dayIn } from "@sentrello/db/day";
import {
  availability,
  canBuy,
  onPreorder,
  preorderRemaining,
} from "./preorder";
import type { shopVariants } from "./schema";

/**
 * A presale is a promise with a date on it, not a backorder with nicer words.
 * What has to hold: the window closes on its own, the promise is counted, and
 * the number the business can actually make is the ceiling.
 */

type Variant = typeof shopVariants.$inferSelect;

const variant = (over: Partial<Variant> = {}): Variant =>
  ({
    id: "v1",
    organizationId: "org",
    productId: "p1",
    name: null,
    sku: null,
    priceCents: 1000,
    costCents: null,
    compareAtCents: null,
    stockQty: 0,
    trackStock: true,
    allowBackorder: false,
    lowStockThreshold: null,
    weightGrams: null,
    fileKey: null,
    preorder: false,
    preorderEndsAt: null,
    preorderLimit: null,
    preorderSold: 0,
    preorderNote: null,
    active: true,
    position: 0,
    createdAt: new Date(),
    ...over,
  }) as Variant;

const now = new Date("2026-03-01T12:00:00Z");

test("a presale ends on its own", () => {
  // Nobody has to remember to edit the product on the day.
  const open = variant({
    preorder: true,
    preorderEndsAt: new Date("2026-03-14T00:00:00Z"),
  });
  const closed = variant({
    preorder: true,
    preorderEndsAt: new Date("2026-02-14T00:00:00Z"),
  });

  expect(onPreorder(open, now)).toBe(true);
  expect(onPreorder(closed, now)).toBe(false);
  // And when it has closed it is an ordinary line on ordinary stock — which
  // here is none, so it cannot be bought.
  expect(canBuy(closed, 1, 0, now).ok).toBe(false);
});

test("the promise stops at what the business can make", () => {
  const run = variant({
    preorder: true,
    preorderLimit: 300,
    preorderSold: 298,
  });

  expect(preorderRemaining(run, now)).toBe(2);
  expect(canBuy(run, 2, 0, now).ok).toBe(true);

  const refused = canBuy(run, 3, 0, now);
  expect(refused.ok).toBe(false);
  if (!refused.ok) {
    // The figure travels beside the refusal, never inside it: the brochure page
    // promises the buyer a date and never a count, and this string reaches the
    // public basket route as written. The till reads `available` and says "only
    // 2 free to sell" to somebody who is staff.
    expect(refused.reason).not.toMatch(/\d/);
    expect(refused.reason).toContain("not that much left");
    expect(refused.available).toBe(2);
  }

  const full = variant({ preorder: true, preorderLimit: 5, preorderSold: 5 });
  const none = canBuy(full, 1, 0, now);
  expect(none.ok).toBe(false);
  if (!none.ok) expect(none.reason).toContain("fully committed");
});

test("a presale with no limit is as many as are asked for", () => {
  const open = variant({ preorder: true, preorderLimit: null });
  expect(preorderRemaining(open, now)).toBeNull();
  expect(canBuy(open, 500, 0, now).ok).toBe(true);
});

test("a presale sells while stock says nothing is left", () => {
  // The whole point: three hundred prints that do not exist yet.
  const run = variant({ preorder: true, trackStock: true });
  expect(canBuy(run, 1, 0, now).ok).toBe(true);
});

test("an ordinary variant is unchanged by any of this", () => {
  expect(canBuy(variant({}), 3, 3, now).ok).toBe(true);
  expect(canBuy(variant({}), 4, 3, now).ok).toBe(false);
  expect(canBuy(variant({ allowBackorder: true }), 9, 0, now).ok).toBe(true);
  // Not tracked at all: there is no number to compare against, and null says
  // so rather than a zero that would read as "sold out".
  expect(canBuy(variant({ trackStock: false }), 9, null, now).ok).toBe(true);
});

test("what a stranger is told is a date, never a count", () => {
  const run = variant({
    preorder: true,
    preorderLimit: 300,
    preorderSold: 12,
    preorderEndsAt: new Date("2026-03-14T00:00:00Z"),
    preorderNote: "Ships from 14 March",
  });

  const shown = availability(run, 0, now);
  expect(shown).toEqual({
    available: true,
    preorder: true,
    note: "Ships from 14 March",
    endsAt: "2026-03-14T00:00:00.000Z",
  });
  // Nothing in there says 288.
  expect(JSON.stringify(shown)).not.toContain("288");
  expect(JSON.stringify(shown)).not.toContain("300");
});

/**
 * A presale runs on its last day.
 *
 * `preorderEndsAt` is a day: the screen slices the stored value to ten characters
 * for a date input and sends it back through `new Date(...).toISOString()`, so the
 * chosen day arrives at midnight UTC wearing a timestamp's clothes. Compared with
 * the clock — which is what this did — a presale ending on the 15th closed at the
 * first second of the 15th, and the final day of every presale never happened.
 *
 * The existing tests used 2027 and 2020, so the edge that was wrong sat a long way
 * from either of them.
 */
test("a presale ending today is still open today", () => {
  const onSale = variant({
    preorder: true,
    preorderEndsAt: new Date("2026-10-15T00:00:00.000Z"),
  });
  // Late on the day it ends, which the old comparison had already closed.
  expect(onPreorder(onSale, new Date("2026-10-15T18:00:00.000Z"))).toBe(true);
  // And the day after is shut.
  expect(onPreorder(onSale, new Date("2026-10-16T00:30:00.000Z"))).toBe(false);
});

/** A caller that knows the business's day gets the whole of it. */
test("a business west of Greenwich can pass its own day", () => {
  const onSale = variant({
    preorder: true,
    preorderEndsAt: new Date("2026-10-15T00:00:00.000Z"),
  });
  const utcIsAlreadyTomorrow = new Date("2026-10-16T02:00:00.000Z");
  // New York is still on the 15th at that instant.
  const theirDay = new Date("2026-10-15T00:00:00.000Z");
  expect(onPreorder(onSale, utcIsAlreadyTomorrow, theirDay)).toBe(true);
});

/**
 * The last day of a presale is the whole of that day where the business is.
 *
 * Every caller passed UTC's day, so a New York presale ending on 1 November
 * closed at eight that evening, the night the clocks went back.
 */
test("a New York presale is still on at ten at night on its last day", () => {
  const late = new Date("2026-11-02T03:00:00Z"); // 22:00 on 1 November there
  const v = variant({
    preorder: true,
    preorderEndsAt: new Date("2026-11-01T00:00:00Z"),
  });
  const today = dayIn(late, "America/New_York");
  expect(canBuy(v, 1, 0, late, today).ok).toBe(true);
  expect(availability(v, 0, late, today).preorder).toBe(true);
  // And the next morning it is over.
  const next = new Date("2026-11-02T14:00:00Z");
  expect(
    availability(v, 0, next, dayIn(next, "America/New_York")).preorder,
  ).toBe(false);
});

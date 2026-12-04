import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { priceIn } from "./catalogue";
import { windowedPrices } from "./price-windows";
import {
  shopPriceWindowItems,
  shopPriceWindows,
  shopProducts,
  shopVariants,
} from "./schema";

/**
 * A happy hour, against the database and the clock.
 *
 * The schedule arithmetic is tested on its own in `price-windows.test.ts`,
 * which has no database in it. What is checked here is the half that needs
 * one: that a window reaches the price a customer is actually charged, that it
 * reaches the counter and the website separately, and that nothing it does not
 * name changes price.
 *
 * Every moment is passed in rather than waited for. A test that only passes
 * between noon and four on a weekday is a test that fails on Sunday for no
 * reason anybody can act on.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const ORG = `pw-${suffix}`;

let onOfferId: string;
let untouchedId: string;
let windowId: string;

/** A Wednesday. Noon, half past four, and one in the morning on the Thursday. */
const WEDNESDAY_NOON = new Date("2026-07-15T12:00:00Z");
const WEDNESDAY_LATE = new Date("2026-07-15T16:30:00Z");

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  await makeOrganization(ORG);

  const [product] = await db
    .insert(shopProducts)
    .values({
      organizationId: ORG,
      name: "Drinks",
      slug: `drinks-${suffix}`,
      status: "published",
    })
    .returning();
  if (!product) throw new Error("no product");

  const made = await db
    .insert(shopVariants)
    .values([
      { organizationId: ORG, productId: product.id, priceCents: 700 },
      { organizationId: ORG, productId: product.id, priceCents: 500 },
    ])
    .returning();
  const [onOffer, untouched] = made;
  if (!onOffer || !untouched) throw new Error("no variants");
  onOfferId = onOffer.id;
  untouchedId = untouched.id;

  // Monday to Friday, noon until four, at the counter only — the offer the bar
  // down the road actually runs.
  const [window] = await db
    .insert(shopPriceWindows)
    .values({
      organizationId: ORG,
      name: "Happy hour",
      weekdays: [1, 2, 3, 4, 5],
      startMinute: 12 * 60,
      endMinute: 16 * 60,
      atTill: true,
      online: false,
    })
    .returning();
  if (!window) throw new Error("no window");
  windowId = window.id;

  await db.insert(shopPriceWindowItems).values({
    windowId: window.id,
    variantId: onOffer.id,
    currency: "USD",
    priceCents: 400,
  });
});

afterAll(async () => {
  await dropOrganization(ORG);
});

const at = (when: Date, channel: "till" | "online") =>
  priceIn({ id: onOfferId, priceCents: 700, compareAtCents: null }, "USD", {
    organizationId: ORG,
    channel,
    when,
  });

test("inside the window the counter charges the offer price", async () => {
  const priced = await at(WEDNESDAY_NOON, "till");
  expect(priced.priceCents).toBe(400);
});

/**
 * And the ordinary price is what a shopper sees struck through.
 *
 * Not an older sale price and not nothing: the number the offer undercuts is
 * the only one that makes the saving true.
 */
test("the offer strikes through the ordinary price", async () => {
  const priced = await at(WEDNESDAY_NOON, "till");
  expect(priced.compareAtCents).toBe(700);
});

test("outside the window the counter charges the ordinary price", async () => {
  const priced = await at(WEDNESDAY_LATE, "till");
  expect(priced.priceCents).toBe(700);
  expect(priced.compareAtCents).toBeNull();
});

/**
 * The website is a separate switch, and it is off here.
 *
 * A noon-to-four offer is usually a premises offer. Somebody at the bar gets
 * it; somebody ordering a delivery at half past two does not, unless the
 * business said otherwise.
 */
test("a till-only offer does not reach the website", async () => {
  const priced = await at(WEDNESDAY_NOON, "online");
  expect(priced.priceCents).toBe(700);
});

test("turning the website on reaches it, at the same moment", async () => {
  await db
    .update(shopPriceWindows)
    .set({ online: true })
    .where(eq(shopPriceWindows.id, windowId));
  try {
    expect((await at(WEDNESDAY_NOON, "online")).priceCents).toBe(400);
  } finally {
    await db
      .update(shopPriceWindows)
      .set({ online: false })
      .where(eq(shopPriceWindows.id, windowId));
  }
});

/** Everything the window does not name costs what it always costs. */
test("a product not on the offer is not touched", async () => {
  const priced = await priceIn(
    { id: untouchedId, priceCents: 500, compareAtCents: null },
    "USD",
    { organizationId: ORG, channel: "till", when: WEDNESDAY_NOON },
  );
  expect(priced.priceCents).toBe(500);
});

/** Switched off without being deleted, so last summer's offer can come back. */
test("an inactive window charges nothing special", async () => {
  await db
    .update(shopPriceWindows)
    .set({ active: false })
    .where(eq(shopPriceWindows.id, windowId));
  try {
    expect((await at(WEDNESDAY_NOON, "till")).priceCents).toBe(700);
  } finally {
    await db
      .update(shopPriceWindows)
      .set({ active: true })
      .where(eq(shopPriceWindows.id, windowId));
  }
});

/**
 * Two offers covering one moment: the cheaper one wins.
 *
 * Charging the dearer of two prices a business has itself advertised is the
 * answer nobody would defend to a customer standing at the counter.
 */
test("when two windows overlap the customer gets the lower price", async () => {
  const [second] = await db
    .insert(shopPriceWindows)
    .values({
      organizationId: ORG,
      name: "Lunch deal",
      weekdays: [1, 2, 3, 4, 5],
      startMinute: 11 * 60,
      endMinute: 14 * 60,
      atTill: true,
    })
    .returning();
  if (!second) throw new Error("no second window");
  await db.insert(shopPriceWindowItems).values({
    windowId: second.id,
    variantId: onOfferId,
    currency: "USD",
    priceCents: 350,
  });

  try {
    const found = await windowedPrices(
      ORG,
      [onOfferId],
      "USD",
      "till",
      WEDNESDAY_NOON,
    );
    expect(found.get(onOfferId)?.priceCents).toBe(350);
    expect(found.get(onOfferId)?.windowName).toBe("Lunch deal");
  } finally {
    await db.delete(shopPriceWindows).where(eq(shopPriceWindows.id, second.id));
  }
});

/** Another currency is another price, never this one's number. */
test("a window priced in one currency does not price another", async () => {
  const found = await windowedPrices(
    ORG,
    [onOfferId],
    "CAD",
    "till",
    WEDNESDAY_NOON,
  );
  expect(found.size).toBe(0);
});

/** The organization's own clock decides, not the server's. */
test("the schedule is read in the business's timezone", async () => {
  // 20:00 UTC is one in the afternoon in Denver and inside a noon-to-four
  // window there; in UTC it is four hours past the end of one.
  const evening = new Date("2026-07-15T20:00:00Z");
  expect((await at(evening, "till")).priceCents).toBe(700);

  await db
    .update(schema.organizations)
    .set({ timezone: "America/Denver" })
    .where(eq(schema.organizations.id, ORG));
  try {
    expect((await at(evening, "till")).priceCents).toBe(400);
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, ORG));
  }
});

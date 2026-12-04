import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import { createCheckout, setLine, viewCheckout } from "./checkout";
import shopModule from "./index";
import { defaultWarehouse } from "./inventory";
import { placeOrder } from "./orders";
import { shopSettings } from "./schema";
import {
  shopCheckoutLines,
  shopCheckouts,
  shopOrderLines,
  shopOrders,
} from "./schema-sales";

/**
 * Where the customer is, when nothing is being posted to them.
 *
 * A basket of downloads deliberately asks for no delivery address — six fields
 * of friction in front of a €20 file is the checkout somebody abandons — and
 * the cost of that was silent: no address, no place, no tax. VAT on a digital
 * supply to a consumer is due in the consumer's own country in the EU and in
 * the UK alike, from the first sale and with no small-seller threshold to hide
 * behind, so every download this shop sold into Germany went out zero-rated
 * with an invoice saying so.
 *
 * The answer is not the address. It is the two items the rules name — the
 * customer's billing address and the country their connection came from — and
 * a refusal when they are missing or disagree. A digital sale needs less than
 * a parcel and more than nothing.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `digital-${suffix}@example.test`;
const STOREFRONT = `https://digital-${suffix}.example.test`;

const app = registerForTest(shopModule);

let orgId: string;
let headers: Headers;
/** €20.00, so 19% is 380 cents and 20% is 400 — both whole. */
const PRICE = 2_000;
let downloadId: string;
let paperbackId: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Digital ${suffix}`, slug: `digital-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      allowedOrigins: [STOREFRONT],
      currency: "EUR",
      pricesIncludeTax: false,
    }),
  });
  await defaultWarehouse(orgId);

  /*
   * Two classes, because the whole US answer lives in the difference between
   * them. A paperback is taxable in California; a download is not, and the
   * shop says so by having typed no rate for it rather than by anything here
   * knowing which of the fifty states tax what.
   */
  const classes: Record<string, string> = {};
  for (const name of ["Standard", "Digital"]) {
    const made = await app.request("http://localhost/api/shop/tax/classes", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: `${name} ${suffix}` }),
    });
    const { taxClass } = (await made.json()) as { taxClass: { id: string } };
    classes[name] = taxClass.id;
  }
  const standard = classes.Standard ?? "";
  const digital = classes.Digital ?? "";

  for (const rate of [
    // Goods: Germany, the UK, Ontario, and California — the last written per
    // state, which is what makes this shop one that taxes the US by state.
    { taxClassId: standard, country: "DE", region: null, ratePpm: 190_000 },
    { taxClassId: standard, country: "GB", region: null, ratePpm: 200_000 },
    { taxClassId: standard, country: "CA", region: "ON", ratePpm: 130_000 },
    { taxClassId: standard, country: "US", region: "CA", ratePpm: 87_500 },
    // Downloads: the EU and the UK charge the customer's own VAT, and Canada
    // charges GST/HST on a digital supply too. The US is deliberately absent.
    { taxClassId: digital, country: "DE", region: null, ratePpm: 190_000 },
    { taxClassId: digital, country: "GB", region: null, ratePpm: 200_000 },
    { taxClassId: digital, country: "CA", region: "ON", ratePpm: 130_000 },
  ]) {
    await app.request("http://localhost/api/shop/tax/rates", {
      method: "PUT",
      headers,
      body: JSON.stringify(rate),
    });
  }

  for (const spec of [
    { name: "A download", kind: "digital", taxClassId: digital },
    { name: "A paperback", taxClassId: standard, stockQty: 20 },
  ]) {
    const made = await app.request("http://localhost/api/shop/products", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...spec, priceCents: PRICE }),
    });
    const body = (await made.json()) as {
      product: { id: string };
      variant: { id: string };
    };
    await app.request(`http://localhost/api/shop/products/${body.product.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ status: "published" }),
    });
    if (spec.kind === "digital") downloadId = body.variant.id;
    else paperbackId = body.variant.id;
  }
});

afterAll(async () => {
  const orders = await db
    .select({ id: shopOrders.id })
    .from(shopOrders)
    .where(eq(shopOrders.organizationId, orgId));
  for (const order of orders) {
    await db.delete(shopOrderLines).where(eq(shopOrderLines.orderId, order.id));
  }
  await db.execute(
    sql`delete from shop.order_events where organization_id = ${orgId}`,
  );
  await db.execute(
    sql`delete from shop.downloads where organization_id = ${orgId}`,
  );
  await db.delete(shopOrders).where(eq(shopOrders.organizationId, orgId));

  const checkouts = await db
    .select({ id: shopCheckouts.id })
    .from(shopCheckouts)
    .where(eq(shopCheckouts.organizationId, orgId));
  if (checkouts.length) {
    await db.delete(shopCheckoutLines).where(
      inArray(
        shopCheckoutLines.checkoutId,
        checkouts.map((c) => c.id),
      ),
    );
  }
  await db.delete(shopCheckouts).where(eq(shopCheckouts.organizationId, orgId));
  for (const table of [
    "allocations",
    "stock_moves",
    "stock_layers",
    "stock",
    "warehouses",
    "variants",
    "products",
    "tax_rates",
    "tax_classes",
  ]) {
    await db.execute(
      sql`delete from shop.${sql.raw(table)} where organization_id = ${orgId}`,
    );
  }
  await db.execute(
    sql`delete from journal_lines where entry_id in (select id from journal_entries where organization_id = ${orgId})`,
  );
  await db.execute(
    sql`delete from journal_entries where organization_id = ${orgId}`,
  );
  await db.execute(sql`delete from accounts where organization_id = ${orgId}`);
  await db.execute(
    sql`delete from activities where organization_id = ${orgId}`,
  );
  await db.execute(sql`delete from contacts where organization_id = ${orgId}`);
  await db.delete(shopSettings).where(eq(shopSettings.organizationId, orgId));

  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

/** The basket as the next page load would find it. */
async function reread(id: string) {
  const [row] = await db
    .select()
    .from(shopCheckouts)
    .where(eq(shopCheckouts.id, id));
  if (!row) throw new Error("the basket vanished");
  return row;
}

/** A basket from a website: an email, one line, and nothing else yet. */
async function basketOf(variantId: string) {
  await resetRateLimits();
  const checkout = await createCheckout(orgId, {
    email: "buyer@example.test",
  });
  expect(await setLine(checkout, variantId, 1)).toEqual({ ok: true });
  return reread(checkout.id);
}

/** What the customer says, and what their connection said. */
async function saysTheyAreIn(
  id: string,
  where: { country?: string; region?: string } | null,
  seen?: string,
) {
  await db
    .update(shopCheckouts)
    .set({ billingAddress: where, ipCountry: seen ?? null })
    .where(eq(shopCheckouts.id, id));
  return reread(id);
}

const NO_COUNTRY =
  "the country you are in is needed before this can be paid for";
const NO_REGION =
  "the state or province you are in is needed before this can be paid for";
const DISAGREES =
  "the country you chose is not the one you appear to be connecting from, so it needs confirming";

test("a download bought by a German consumer carries German VAT", async () => {
  const basket = await basketOf(downloadId);
  const view = await viewCheckout(
    await saysTheyAreIn(
      basket.id,
      {
        country: "DE",
      },
      "DE",
    ),
  );

  // 19% of €20.00. This was 0 — no parcel, so no address, so no place, so no
  // tax — on a supply that is taxable in Germany from the very first euro.
  expect(view?.totals.taxCents).toBe(380);
  expect(view?.totals.totalCents).toBe(2_380);
  expect(view?.place.country).toBe("DE");
  expect(view?.place.basis).toBe("declared");
  expect(view?.ready).toBe(true);
  // And still no street asked for. Less than a parcel, more than nothing.
  expect(view?.needsAddress).toBe(false);
  expect(view?.needsCountry).toBe(true);
  expect(view?.needsRegion).toBe(false);
});

test("the same download to a UK consumer carries UK VAT", async () => {
  const basket = await basketOf(downloadId);
  const view = await viewCheckout(
    await saysTheyAreIn(basket.id, { country: "GB" }, "GB"),
  );

  // 20%, not Germany's 19% and not the shop's own rate. The UK works the same
  // way as the EU on this and has done since it left it.
  expect(view?.totals.taxCents).toBe(400);
  expect(view?.totals.totalCents).toBe(2_400);
  expect(view?.ready).toBe(true);
});

test("a download to Ontario carries GST/HST, because Canada taxes one too", async () => {
  const basket = await basketOf(downloadId);
  const view = await viewCheckout(
    await saysTheyAreIn(basket.id, { country: "CA", region: "ON" }, "CA"),
  );

  expect(view?.totals.taxCents).toBe(260);
  expect(view?.ready).toBe(true);
});

/**
 * Nothing charged, on purpose and provably.
 *
 * Many US states do not tax a digital product at all, and the shop says which
 * by the rates it has typed — nothing here holds a table of fifty states that
 * would be wrong within a year. What has to be true is that this zero is not
 * the old one: the customer is placed, the basis says how, and the very same
 * address on something physical is taxed at the rate the shop typed for it.
 */
test("a download to a US state that does not tax it is charged nothing, deliberately", async () => {
  const basket = await basketOf(downloadId);
  const view = await viewCheckout(
    await saysTheyAreIn(basket.id, { country: "US", region: "CA" }, "US"),
  );

  expect(view?.totals.taxCents).toBe(0);
  expect(view?.ready).toBe(true);
  // The proof that it is deliberate: the place is established, not missing.
  expect(view?.place).toMatchObject({
    country: "US",
    region: "CA",
    basis: "declared",
  });
  expect(view?.lines[0]?.taxRatePpm).toBe(0);

  // And the same buyer, same state, buying something physical, is taxed —
  // so the zero above is the shop's rate table and not a lost address.
  const parcel = await basketOf(paperbackId);
  await db
    .update(shopCheckouts)
    .set({ shippingAddress: { country: "US", region: "CA" } })
    .where(eq(shopCheckouts.id, parcel.id));
  const posted = await viewCheckout(await reread(parcel.id));
  expect(posted?.lines[0]?.taxRatePpm).toBe(87_500);
  expect(posted?.totals.taxCents).toBe(175);
});

test("a download with nowhere to place the customer is refused, not zero-rated", async () => {
  const basket = await basketOf(downloadId);
  const view = await viewCheckout(basket);

  // Asked on the first draw, before anybody has typed anything — the same
  // mistake as gating the delivery block on an address already being there.
  expect(view?.needsCountry).toBe(true);
  expect(view?.problems).toContain(NO_COUNTRY);
  expect(view?.ready).toBe(false);
  expect(view?.place.basis).toBe("none");
  expect(view?.totals.taxCents).toBe(0);

  // And the payment says the same sentence rather than going through. Zero is
  // never the quiet answer; it is either a rate or a refusal.
  expect(await placeOrder(basket)).toEqual({ error: NO_COUNTRY });
});

test("a US download that has not said which state is refused", async () => {
  const basket = await basketOf(downloadId);
  const view = await viewCheckout(
    await saysTheyAreIn(basket.id, { country: "US" }, "US"),
  );

  // A country is the whole answer for VAT and not nearly enough for a US
  // sales tax, and this shop has said so by typing its US rates per state.
  expect(view?.needsRegion).toBe(true);
  expect(view?.problems).toContain(NO_REGION);
  expect(view?.ready).toBe(false);
  expect(await placeOrder(await reread(basket.id))).toEqual({
    error: NO_REGION,
  });
});

test("a country nobody needs is a country nobody is asked for", async () => {
  // Germany again, and no state asked: the shop's German rate is written for
  // the country, so there is no second question to put in front of anybody.
  const basket = await basketOf(downloadId);
  const view = await viewCheckout(
    await saysTheyAreIn(basket.id, { country: "DE" }, "DE"),
  );
  expect(view?.needsRegion).toBe(false);
  expect(view?.problems).toEqual([]);
});

test("evidence that contradicts itself is put back to the customer", async () => {
  const basket = await basketOf(downloadId);
  const disputed = await saysTheyAreIn(basket.id, { country: "DE" }, "FR");
  const view = await viewCheckout(disputed);

  // Not resolved by picking whichever item was easier to read. Two items that
  // name two countries establish neither, and the rule is to ask.
  expect(view?.problems).toContain(DISAGREES);
  expect(view?.ready).toBe(false);
  expect(await placeOrder(disputed)).toEqual({ error: DISAGREES });

  await db
    .update(shopCheckouts)
    .set({ placeConfirmed: true })
    .where(eq(shopCheckouts.id, basket.id));
  const stood = await viewCheckout(await reread(basket.id));
  expect(stood?.problems).toEqual([]);
  expect(stood?.totals.taxCents).toBe(380);
});

/**
 * What the order has to carry for a VAT return to find it.
 *
 * A return computed from the ledger knows what was charged; it cannot know
 * which member state it belongs to unless the sale says. An order posted
 * somewhere always could — the address is on it — and a download could not,
 * which is how a digital sale would have reached a return as an unplaceable
 * figure even once it was taxed correctly.
 */
test("a digital sale records the member state, the rate and what placed it", async () => {
  const basket = await basketOf(downloadId);
  const placed = await placeOrder(
    await saysTheyAreIn(basket.id, { country: "DE" }, "DE"),
  );
  if ("error" in placed) throw new Error(placed.error);

  expect(placed.order.taxCountry).toBe("DE");
  expect(placed.order.taxRegion).toBeNull();
  expect(placed.order.taxBasis).toBe("declared");
  expect(placed.order.taxCents).toBe(380);
  // Both items, kept for as long as the order is: "we charged 19%" is not an
  // answer to an inspector without "because these two things said Germany".
  expect(placed.order.taxEvidence).toEqual([
    { kind: "billing-address", country: "DE", region: null },
    { kind: "ip-address", country: "DE" },
  ]);

  const [line] = await db
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, placed.order.id));
  // Millionths, because a return is filed per rate and 19% has to be 19%.
  expect(line?.taxRatePpm).toBe(190_000);
  expect(line?.taxCents).toBe(380);
});

test("the storefront reads the country off the connection, not off a guess", async () => {
  await resetRateLimits();
  const opened = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: STOREFRONT,
        // What a proxy in front of the instance sets. Nothing is asked of
        // anybody else: a shop is not a reason to tell a third party who is
        // buying what.
        "cf-ipcountry": "FR",
      },
      body: JSON.stringify({ variantId: downloadId, email: "b@example.test" }),
    },
  );
  expect(opened.status).toBe(201);
  const { checkout } = (await opened.json()) as { checkout: { token: string } };

  const said = await app.request(
    `http://localhost/api/shop/storefront/checkout/${checkout.token}`,
    {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        origin: STOREFRONT,
        "cf-ipcountry": "FR",
      },
      body: JSON.stringify({ billingAddress: { country: "DE" } }),
    },
  );
  const body = (await said.json()) as {
    checkout: { problems: string[]; ready: boolean };
  };
  expect(body.checkout.problems).toContain(DISAGREES);

  const confirmed = await app.request(
    `http://localhost/api/shop/storefront/checkout/${checkout.token}`,
    {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        origin: STOREFRONT,
        "cf-ipcountry": "FR",
      },
      body: JSON.stringify({ confirmPlace: true }),
    },
  );
  const after = (await confirmed.json()) as {
    checkout: { ready: boolean; totals: { taxCents: number } };
  };
  expect(after.checkout.ready).toBe(true);
  expect(after.checkout.totals.taxCents).toBe(380);
});

/* ------------------------------------------------------------------ *
 * The same shape one more time: a place that was typed rather than
 * chosen, and a rate lookup that answered zero because it matched
 * nothing.
 * ------------------------------------------------------------------ */

/** A storefront basket, as a website really opens one. */
async function fromAWebsite(variantId: string) {
  await resetRateLimits();
  const opened = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: STOREFRONT,
        "cf-ipcountry": "US",
      },
      body: JSON.stringify({ variantId, email: "b@example.test" }),
    },
  );
  const { checkout } = (await opened.json()) as { checkout: { token: string } };
  return checkout.token;
}

async function patch(token: string, body: Record<string, unknown>) {
  const res = await app.request(
    `http://localhost/api/shop/storefront/checkout/${token}`,
    {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        origin: STOREFRONT,
        "cf-ipcountry": "US",
      },
      body: JSON.stringify(body),
    },
  );
  return (await res.json()) as {
    checkout: {
      ready: boolean;
      problems: string[];
      totals: { taxCents: number };
      shippingAddress: { region?: string } | null;
    };
  };
}

/**
 * "New York" is New York, not nowhere.
 *
 * A rate is recorded under the code, the box asked for free text, and the two
 * never met: no matching row, no country-wide row to fall back to, and a rate
 * of zero that read exactly like a business with no nexus in that state. The
 * country beside it had been a list since somebody typed "UK".
 */
test("a state written out in full is still the state", async () => {
  const token = await fromAWebsite(paperbackId);
  const body = await patch(token, {
    shippingAddress: {
      name: "A Buyer",
      line1: "1 Example Street",
      city: "Los Angeles",
      region: "California",
      postalCode: "90001",
      country: "US",
    },
  });

  // Stored as the code the rate is under, so the lookup is the one that was
  // always intended rather than a near miss.
  expect(body.checkout.shippingAddress?.region).toBe("CA");
  // 8.75% of $20.00. This was 0.
  expect(body.checkout.totals.taxCents).toBe(175);
  expect(body.checkout.ready).toBe(true);
});

/**
 * And anything that is not a state at all is said out loud.
 *
 * Normalising covers the honest typo; this covers the rest. Zero is a real
 * answer in plenty of places — a state with no nexus, a business under a
 * threshold — and it has to be reachable only on purpose.
 */
test("a place we cannot recognise is refused, never charged at zero", async () => {
  const token = await fromAWebsite(paperbackId);
  const body = await patch(token, {
    shippingAddress: {
      name: "A Buyer",
      line1: "1 Example Street",
      city: "Nowhere",
      region: "Nu York",
      postalCode: "00000",
      country: "US",
    },
  });

  expect(body.checkout.problems).toContain(
    '"Nu York" is not a state or province we recognize, so the tax cannot be worked out',
  );
  expect(body.checkout.ready).toBe(false);
});

/**
 * A state the shop has no rate for is nothing, on purpose.
 *
 * The other side of the same coin, and the reason the check above is narrow:
 * a business with nexus in California and nowhere else charges a customer in
 * Texas nothing, and that is correct. What separates it from the bug is that
 * Texas is a state we recognise and the place is established.
 */
test("a recognised state the shop does not tax is charged nothing, and goes through", async () => {
  const token = await fromAWebsite(paperbackId);
  const body = await patch(token, {
    shippingAddress: {
      name: "A Buyer",
      line1: "1 Example Street",
      city: "Austin",
      region: "TX",
      postalCode: "73301",
      country: "US",
    },
  });

  expect(body.checkout.totals.taxCents).toBe(0);
  expect(body.checkout.problems).toEqual([]);
  expect(body.checkout.ready).toBe(true);
});

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import shopModule from "./index";
import {
  shopProducts,
  shopSettings,
  shopTaxRates,
  shopVariants,
} from "./schema";
import {
  shopCheckoutLines,
  shopCheckouts,
  shopDiscounts,
} from "./schema-sales";

/**
 * A basket, from an empty one to something that could be paid for.
 *
 * Every request below is the storefront's: no session, an `Origin` header from
 * a site the shop allowed, and nothing but a token to identify the basket. If
 * any of this can be made to quote a price the shop did not set, the shop is
 * broken in the way that costs a business money.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `checkout-${suffix}@example.test`;
// Unique per run, so a crashed run's leftover rows cannot be the shop this
// run's storefront resolves to.
const STOREFRONT = `https://shop-${suffix}.example.test`;
// Was the literal "some-other-org", shared with six other suites. Harmless
// while nothing owned it; with a foreign key behind the column it is a row
// several files would create and delete underneath each other.
const OTHER_ORG = `other-org-${suffix}`;

const app = registerForTest(shopModule);

/**
 * Each test is a different notional caller.
 *
 * The storefront's write limit is real — 30 a minute, one map for the whole
 * process — so without this a file's later tests inherit the hits of its
 * earlier ones and start being refused. That is correct in production and
 * meaningless here.
 */
beforeEach(resetRateLimits);

let orgId: string;
let headers: Headers;

/** What the storefront sends: an origin, and no cookie anywhere. */
const shopper = { origin: STOREFRONT, "content-type": "application/json" };

beforeAll(async () => {
  // The other business has to be a real one: since 2026-09-27 every
  // organization_id in this module's tables has a foreign key behind it.
  await makeOrganization(OTHER_ORG);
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
    body: { name: `Checkout ${suffix}`, slug: `checkout-${suffix}` },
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
      currency: "USD",
      pricesIncludeTax: false,
    }),
  });
});

afterAll(async () => {
  await dropOrganization(OTHER_ORG);
  // The storefront tables are this organization's own; the rest of the shop's
  // rows are cleaned by their own suite.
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
  await db.execute(
    sql`delete from shop.variants where organization_id = ${orgId}`,
  );
  await db.execute(
    sql`delete from shop.products where organization_id = ${orgId}`,
  );
  await db.execute(
    sql`delete from shop.discounts where organization_id = ${orgId}`,
  );
  await db.execute(
    sql`delete from shop.shipping_rates where organization_id = ${orgId}`,
  );
  await db.execute(
    sql`delete from shop.shipping_zones where organization_id = ${orgId}`,
  );
  await db.execute(
    sql`delete from shop.tax_rates where organization_id = ${orgId}`,
  );
  await db.execute(
    sql`delete from shop.tax_classes where organization_id = ${orgId}`,
  );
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

/** Admin: create a published product with one variant. */
async function published(
  name: string,
  priceCents: number,
  extra: Record<string, unknown> = {},
): Promise<{ productId: string; variantId: string }> {
  const created = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, priceCents, ...extra }),
  });
  const { product, variant } = (await created.json()) as {
    product: { id: string };
    variant: { id: string };
  };
  await app.request(`http://localhost/api/shop/products/${product.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });
  return { productId: product.id, variantId: variant.id };
}

interface View {
  token: string;
  totals: {
    subtotalCents: number;
    taxCents: number;
    shippingCents: number;
    discountCents: number;
    totalCents: number;
  };
  lines: { quantity: number; unitPriceCents: number }[];
  shipping: {
    chosen: string | null;
    options: { id: string; name: string; priceCents: number }[];
  };
  ready: boolean;
  problems: string[];
  discount: { code: string; amountCents: number } | null;
}

async function storefront(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return app.request(`http://localhost${path}`, {
    ...init,
    headers: { ...shopper, ...(init.headers as Record<string, string>) },
  });
}

async function openBasket(body: unknown): Promise<View> {
  const res = await storefront("/api/shop/storefront/checkout", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const { checkout } = (await res.json()) as { checkout: View };
  return checkout;
}

test("a site nobody allowed gets nothing at all", async () => {
  const res = await app.request(
    "http://localhost/api/shop/storefront/products",
    { headers: { origin: "https://not-ours.example" } },
  );
  // 404 rather than 403: a refusal that names the shop confirms it exists.
  expect(res.status).toBe(404);
});

test("the storefront sees published products, and never the private numbers", async () => {
  const { productId } = await published("Enamel mug", 1800, {
    costCents: 400,
    stockQty: 12,
  });

  const res = await storefront("/api/shop/storefront/products");
  expect(res.status).toBe(200);
  const { products } = (await res.json()) as {
    products: {
      id: string;
      variants: { available: boolean; priceCents: number }[];
    }[];
  };

  const mug = products.find((p) => p.id === productId);
  expect(mug?.variants[0]?.priceCents).toBe(1800);
  // Available, not "12 left": a competitor should not be able to read the
  // stock room off a public page.
  expect(mug?.variants[0]?.available).toBe(true);
  expect(JSON.stringify(products)).not.toContain("costCents");
  expect(JSON.stringify(products)).not.toContain("stockQty");
});

test("a draft product is not in the shop at all", async () => {
  const created = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Not ready", priceCents: 500 }),
  });
  const { product, variant } = (await created.json()) as {
    product: { slug: string };
    variant: { id: string };
  };

  const res = await storefront(`/api/shop/storefront/products/${product.slug}`);
  expect(res.status).toBe(404);

  // And it cannot be put in a basket by naming its variant directly.
  const basket = await storefront("/api/shop/storefront/checkout", {
    method: "POST",
    body: JSON.stringify({ variantId: variant.id, quantity: 1 }),
  });
  expect(basket.status).toBe(400);
});

test("the basket prices itself, and the browser's numbers are ignored", async () => {
  const { variantId } = await published("Oak stool", 4500);

  const basket = await openBasket({
    variantId,
    quantity: 2,
    // All of this is a suggestion from a stranger, and none of it is read.
    unitPriceCents: 1,
    totalCents: 1,
    taxCents: 0,
  });

  expect(basket.lines[0]?.unitPriceCents).toBe(4500);
  expect(basket.totals.subtotalCents).toBe(9000);
  expect(basket.totals.totalCents).toBe(9000);
});

test("setting a quantity sets it, and zero takes the line out", async () => {
  const { variantId } = await published("Tea towel", 700);
  const basket = await openBasket({ variantId, quantity: 1 });

  const again = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/lines`,
    { method: "POST", body: JSON.stringify({ variantId, quantity: 3 }) },
  );
  const { checkout: three } = (await again.json()) as { checkout: View };
  // Set, not added: a storefront that retries must not put six in the basket.
  expect(three.lines[0]?.quantity).toBe(3);
  expect(three.totals.subtotalCents).toBe(2100);

  const removed = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/lines`,
    { method: "POST", body: JSON.stringify({ variantId, quantity: 0 }) },
  );
  const { checkout: empty } = (await removed.json()) as { checkout: View };
  expect(empty.lines).toHaveLength(0);
  expect(empty.problems).toContain("the cart is empty");
});

test("more than there are is refused rather than sold", async () => {
  const { variantId } = await published("Last one", 999, { stockQty: 1 });
  const basket = await openBasket({ variantId, quantity: 1 });

  const greedy = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/lines`,
    { method: "POST", body: JSON.stringify({ variantId, quantity: 5 }) },
  );
  expect(greedy.status).toBe(400);
  expect((await greedy.json()) as { error: string }).toMatchObject({
    error: "there are not enough left",
  });
});

test("tax follows the address, and the most specific rate wins", async () => {
  const taxClass = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Standard ${suffix}` }),
  });
  const { taxClass: cls } = (await taxClass.json()) as {
    taxClass: { id: string };
  };

  // A national rate and a state rate for the same class.
  for (const rate of [
    { country: "US", region: null, rateBp: 0 },
    { country: "US", region: "CO", rateBp: 875 },
    { country: "GB", region: null, rateBp: 2000 },
  ]) {
    await app.request("http://localhost/api/shop/tax/rates", {
      method: "PUT",
      headers,
      body: JSON.stringify({ taxClassId: cls.id, ...rate }),
    });
  }

  const { variantId } = await published("Taxed thing", 10_000, {
    taxClassId: cls.id,
  });
  const basket = await openBasket({ variantId, quantity: 1 });

  const colorado = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        email: "buyer@example.test",
        shippingAddress: { country: "US", region: "CO", city: "Denver" },
      }),
    },
  );
  const { checkout: inColorado } = (await colorado.json()) as {
    checkout: View;
  };
  expect(inColorado.totals.taxCents).toBe(875);

  // Another state of the same country falls back to the national rate.
  const oregon = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        shippingAddress: { country: "US", region: "OR" },
      }),
    },
  );
  const { checkout: inOregon } = (await oregon.json()) as { checkout: View };
  expect(inOregon.totals.taxCents).toBe(0);

  // And a country with no rate at all is zero rather than a refusal.
  const elsewhere = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({ shippingAddress: { country: "NZ" } }),
    },
  );
  const { checkout: abroad } = (await elsewhere.json()) as { checkout: View };
  expect(abroad.totals.taxCents).toBe(0);
});

/**
 * GST and a provincial tax entered as two rates are both charged.
 *
 * Canada 5% and Quebec 9.975% is how somebody who files both returns writes
 * them down. The most specific rate won, so a $100 sale in Quebec was charged
 * the QST alone: $109.98 where $114.98 is owed.
 */
test("a canadian federal rate and a province's own rate are both charged", async () => {
  const created = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Canada ${suffix}` }),
  });
  const { taxClass: cls } = (await created.json()) as {
    taxClass: { id: string };
  };
  for (const rate of [
    { country: "CA", region: null, ratePpm: 50_000 },
    { country: "CA", region: "QC", ratePpm: 99_750 },
    // Harmonized: the HST is the whole tax, and replaces the GST.
    { country: "CA", region: "ON", ratePpm: 130_000 },
    // Entered the way the page describes, as one combined figure.
    { country: "CA", region: "BC", ratePpm: 120_000 },
  ]) {
    const put = await app.request("http://localhost/api/shop/tax/rates", {
      method: "PUT",
      headers,
      body: JSON.stringify({ taxClassId: cls.id, ...rate }),
    });
    expect(put.status).toBe(200);
  }
  const { variantId } = await published("Taxed in Canada", 10_000, {
    taxClassId: cls.id,
  });
  const basket = await openBasket({ variantId, quantity: 1 });
  const taxIn = async (region: string) => {
    const res = await storefront(
      `/api/shop/storefront/checkout/${basket.token}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          email: "buyer@example.test",
          shippingAddress: { country: "CA", region },
        }),
      },
    );
    return ((await res.json()) as { checkout: View }).checkout.totals.taxCents;
  };

  expect(await taxIn("QC")).toBe(1498);
  expect(await taxIn("ON")).toBe(1300);
  expect(await taxIn("BC")).toBe(1200);
  // No rate of its own: the whole-country one, which is the GST.
  expect(await taxIn("AB")).toBe(500);

  /*
   * A near miss is charged as entered, and the rates screen says so.
   *
   * The pair is exact, so Quebec at 9.5% beside Canada 5% is not it: the
   * sale is charged 9.5%, $109.50, and the GST is gone. The pair stays as
   * narrow as it was; what changes is that the list of rates names the
   * figure, on the row it belongs to and on no other.
   */
  const warned = async () => {
    const res = await app.request("http://localhost/api/shop/tax", { headers });
    const { classes } = (await res.json()) as {
      classes: {
        id: string;
        rates: { region: string | null; warning?: string }[];
      }[];
    };
    return Object.fromEntries(
      (classes.find((c) => c.id === cls.id)?.rates ?? [])
        .filter((r) => r.warning)
        .map((r) => [r.region, r.warning]),
    );
  };
  // The pair, a harmonized province and a combined figure: nothing to say.
  expect(await warned()).toEqual({});
  await app.request("http://localhost/api/shop/tax/rates", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      taxClassId: cls.id,
      country: "CA",
      region: "QC",
      ratePpm: 95_000,
    }),
  });
  expect(await taxIn("QC")).toBe(950);
  expect(await warned()).toEqual({
    QC: "A sale in QC will be charged 9.5%, not 14.5%: this rate replaces the whole-of-Canada 5% rather than adding to it. QC's QST is 9.975%. Enter exactly that to charge both taxes, or the two together as 14.975%.",
  });
});

test("a three-decimal rate taxes to the exact cent, and a pre-millionths row reads the same as ever", async () => {
  const created = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Exact ${suffix}` }),
  });
  const { taxClass: cls } = (await created.json()) as {
    taxClass: { id: string };
  };

  // New York City's 8.875% — a rate basis points cannot carry. The response
  // echoes the truth in millionths and the nearest whole basis point beside
  // it, for anything still reading the old field.
  const put = await app.request("http://localhost/api/shop/tax/rates", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      taxClassId: cls.id,
      country: "US",
      region: "NY",
      ratePpm: 88_750,
    }),
  });
  expect((await put.json()) as object).toMatchObject({
    ratePpm: 88_750,
    rateBp: 888,
  });
  // And a British rate written the old way, in basis points.
  await app.request("http://localhost/api/shop/tax/rates", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      taxClassId: cls.id,
      country: "GB",
      region: null,
      rateBp: 2000,
    }),
  });

  const { variantId } = await published("Chair", 100_000, {
    taxClassId: cls.id,
  });
  const basket = await openBasket({ variantId, quantity: 1 });

  // $1,000 at exactly 8.875% is $88.75. The nearest basis point, 8.88%,
  // would have said $88.80 — five cents over, on every such order.
  const manhattan = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        email: "buyer@example.test",
        shippingAddress: { country: "US", region: "NY", city: "New York" },
      }),
    },
  );
  const { checkout: inNewYork } = (await manhattan.json()) as {
    checkout: View;
  };
  expect(inNewYork.totals.taxCents).toBe(8875);
  expect(inNewYork.totals.taxCents).not.toBe(8880);
  expect(inNewYork.totals.totalCents).toBe(108_875);

  // A row written before the millionths column exists has only basis points.
  // It must read as `rateBp × 100` — the identical rate, the identical cent.
  await db.execute(
    sql`update shop.tax_rates set rate_ppm = null
        where organization_id = ${orgId} and country = 'GB'`,
  );
  const london = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({ shippingAddress: { country: "GB" } }),
    },
  );
  const { checkout: inLondon } = (await london.json()) as { checkout: View };
  expect(inLondon.totals.taxCents).toBe(20_000);
});

test("delivery options are the ones that apply, and a price cannot be invented", async () => {
  const zone = await app.request("http://localhost/api/shop/shipping/zones", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `US ${suffix}`, countries: ["US"] }),
  });
  const { zone: made } = (await zone.json()) as { zone: { id: string } };

  await app.request("http://localhost/api/shop/shipping/rates", {
    method: "POST",
    headers,
    body: JSON.stringify({
      zoneId: made.id,
      name: "Standard post",
      kind: "flat",
      priceCents: 599,
    }),
  });
  await app.request("http://localhost/api/shop/shipping/rates", {
    method: "POST",
    headers,
    body: JSON.stringify({
      zoneId: made.id,
      name: "Free over $100",
      kind: "flat",
      priceCents: 0,
      minOrderCents: 10_000,
    }),
  });

  const { variantId } = await published("Shipped thing", 2500);
  const basket = await openBasket({ variantId, quantity: 1 });
  const addressed = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        email: "buyer@example.test",
        shippingAddress: { country: "US", region: "TX", line1: "1 Main St" },
      }),
    },
  );
  const { checkout: withOptions } = (await addressed.json()) as {
    checkout: View;
  };

  // The free-over-$100 rate is not offered on a $25 order, so nobody can pick
  // a price that was never available to them.
  expect(withOptions.shipping.options.map((o) => o.name)).toEqual([
    "Standard post",
  ]);
  // And with only one option there is nothing to choose: a dropdown with one
  // entry that must still be selected is a checkout that refuses payment
  // until somebody clicks the thing already on the screen.
  expect(withOptions.shipping.chosen).toBe(
    withOptions.shipping.options[0]?.id ?? null,
  );
  expect(withOptions.totals.shippingCents).toBe(599);
  expect(withOptions.totals.totalCents).toBe(2500 + 599);
  expect(withOptions.ready).toBe(true);

  // A rate that does not apply to this basket is refused outright.
  const unavailable = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({ shippingRateId: crypto.randomUUID() }),
    },
  );
  expect(unavailable.status).toBe(400);
});

/*
 * A rate chosen and then deleted is not free delivery.
 *
 * With the only rate for the destination gone there was no option left to
 * choose, so nothing was missing: the basket was ready and the parcel went out
 * for nothing.
 */
test("a delivery rate deleted under a basket leaves it unready, not free", async () => {
  const zone = await app.request("http://localhost/api/shop/shipping/zones", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `IE ${suffix}`, countries: ["IE"] }),
  });
  const { zone: ie } = (await zone.json()) as { zone: { id: string } };
  const rate = await app.request("http://localhost/api/shop/shipping/rates", {
    method: "POST",
    headers,
    body: JSON.stringify({
      zoneId: ie.id,
      name: "Island post",
      kind: "flat",
      priceCents: 900,
    }),
  });
  const { rate: made } = (await rate.json()) as { rate: { id: string } };

  const { variantId } = await published("Posted abroad", 3000);
  const basket = await openBasket({ variantId, quantity: 1 });
  const addressed = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        email: "buyer@example.test",
        shippingAddress: { country: "IE", line1: "1 Main St" },
      }),
    },
  );
  const { checkout: before } = (await addressed.json()) as { checkout: View };
  expect(before.totals.shippingCents).toBe(900);

  const gone = await app.request(
    `http://localhost/api/shop/shipping/rates/${made.id}`,
    { method: "DELETE", headers },
  );
  expect(gone.status).toBe(200);

  const after = (await (
    await storefront(`/api/shop/storefront/checkout/${basket.token}`)
  ).json()) as { checkout: View };
  expect(after.checkout.ready, "a basket with no delivery was ready").toBe(
    false,
  );
});

test("changing the address re-prices delivery for where it is now going", async () => {
  // A second zone, so the two places do not share a rate.
  const zone = await app.request("http://localhost/api/shop/shipping/zones", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `NZ ${suffix}`, countries: ["NZ"] }),
  });
  const { zone: nz } = (await zone.json()) as { zone: { id: string } };
  await app.request("http://localhost/api/shop/shipping/rates", {
    method: "POST",
    headers,
    body: JSON.stringify({
      zoneId: nz.id,
      name: "International",
      kind: "flat",
      priceCents: 2400,
    }),
  });

  const { variantId } = await published("Movable", 3000);
  const basket = await openBasket({ variantId, quantity: 1 });

  const inTexas = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        email: "buyer@example.test",
        shippingAddress: { country: "US", region: "TX" },
      }),
    },
  );
  const { checkout: home } = (await inTexas.json()) as { checkout: View };
  expect(home.totals.shippingCents).toBe(599);

  const moved = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({ shippingAddress: { country: "NZ" } }),
    },
  );
  const { checkout: abroad } = (await moved.json()) as { checkout: View };
  // Keeping the old one would deliver to New Zealand at a domestic price.
  expect(abroad.shipping.options.map((o) => o.name)).toEqual(["International"]);
  expect(abroad.totals.shippingCents).toBe(2400);
});

/**
 * A discount can be removed, until it has been used.
 *
 * The Remove button on this screen answered 404 from the day it was written:
 * the module registered GET, POST and PATCH for a discount and no DELETE, and
 * nothing noticed because every sweep asked whether a *route* had a screen,
 * never whether a screen's request had a route.
 *
 * Refused once redeemed, because the takings for that month were what they
 * were and the reports that explain them read the discount by id.
 */
test("a discount goes, unless it has been used", async () => {
  const made = await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code: `gone${suffix}`,
      kind: "percent",
      value: 500,
    }),
  });
  expect(made.status).toBe(201);
  const { discount } = (await made.json()) as { discount: { id: string } };

  const removed = await app.request(
    `http://localhost/api/shop/discounts/${discount.id}`,
    { method: "DELETE", headers },
  );
  expect(removed.status).toBe(200);

  const left = await db
    .select({ id: shopDiscounts.id })
    .from(shopDiscounts)
    .where(eq(shopDiscounts.id, discount.id));
  expect(left).toHaveLength(0);
});

/**
 * A condition on a code that could not be read is refused, not dropped. A
 * minimum sent as a list was stored as no minimum and a product sent as an
 * object as no product, so a code meant for one thing over $25 took money off
 * every basket.
 */
test("a discount's conditions are refused when unreadable, not dropped", async () => {
  for (const [field, value] of [
    ["minSubtotalCents", ["2500"]],
    ["minSubtotalCents", {}],
    ["productId", {}],
    ["collectionId", ["x"]],
    ["maxRedemptions", []],
  ] as const) {
    const res = await app.request("http://localhost/api/shop/discounts", {
      method: "POST",
      headers,
      body: JSON.stringify({
        code: `cond${suffix}${field.length}${Array.isArray(value) ? 1 : 0}`,
        kind: "percent",
        value: 500,
        [field]: value,
      }),
    });
    expect([field, res.status]).toEqual([field, 400]);
  }
  const kept = await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code: `min${suffix}`,
      kind: "percent",
      value: 500,
      minSubtotalCents: 2500,
    }),
  });
  expect(kept.status).toBe(201);
  const { discount } = (await kept.json()) as {
    discount: { minSubtotalCents: number };
  };
  expect(discount.minSubtotalCents).toBe(2500);
});

test("a discount that has been redeemed is kept", async () => {
  const made = await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code: `used${suffix}`,
      kind: "percent",
      value: 500,
    }),
  });
  const { discount } = (await made.json()) as { discount: { id: string } };

  // As an order would leave it.
  await db
    .update(shopDiscounts)
    .set({ redemptions: 1 })
    .where(eq(shopDiscounts.id, discount.id));

  const refused = await app.request(
    `http://localhost/api/shop/discounts/${discount.id}`,
    { method: "DELETE", headers },
  );
  expect(refused.status).toBe(409);
  expect((await refused.json()) as { error: string }).toMatchObject({
    error: expect.stringContaining("switch it off instead"),
  });

  const still = await db
    .select({ id: shopDiscounts.id })
    .from(shopDiscounts)
    .where(eq(shopDiscounts.id, discount.id));
  expect(still).toHaveLength(1);
});

test("a code says why it was refused, and takes off what it says", async () => {
  await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code: `tenoff${suffix}`,
      kind: "percent",
      value: 1000,
      minSubtotalCents: 2000,
    }),
  });

  const { variantId } = await published("Discountable", 1500);
  const basket = await openBasket({ variantId, quantity: 1 });

  const tooSmall = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/code`,
    { method: "POST", body: JSON.stringify({ code: `TENOFF${suffix}` }) },
  );
  expect(tooSmall.status).toBe(400);
  expect((await tooSmall.json()) as { refused: string }).toMatchObject({
    refused: "too-small",
  });

  await storefront(`/api/shop/storefront/checkout/${basket.token}/lines`, {
    method: "POST",
    body: JSON.stringify({ variantId, quantity: 2 }),
  });
  const accepted = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/code`,
    // Typed off an email, in lower case, with a trailing space.
    { method: "POST", body: JSON.stringify({ code: ` tenoff${suffix} ` }) },
  );
  const { checkout } = (await accepted.json()) as { checkout: View };
  expect(checkout.totals.discountCents).toBe(300);
  expect(checkout.totals.totalCents).toBe(2700);

  const unknown = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/code`,
    { method: "POST", body: JSON.stringify({ code: "NOTACODE" }) },
  );
  expect((await unknown.json()) as { refused: string }).toMatchObject({
    refused: "unknown",
  });
});

test("a basket cannot be read with somebody else's token", async () => {
  const { variantId } = await published("Private basket", 1000);
  await openBasket({ variantId, quantity: 1 });

  const res = await storefront(
    `/api/shop/storefront/checkout/${crypto.randomUUID()}`,
  );
  expect(res.status).toBe(404);
});

test("a product unpublished after it was added drops out of the basket", async () => {
  const { productId, variantId } = await published("Withdrawn", 2000);
  const basket = await openBasket({ variantId, quantity: 1 });
  expect(basket.totals.totalCents).toBe(2000);

  await app.request(`http://localhost/api/shop/products/${productId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "draft" }),
  });

  const after = (await (
    await storefront(`/api/shop/storefront/checkout/${basket.token}`)
  ).json()) as { checkout: View };
  // Nobody pays for something the shop stopped selling while they shopped.
  expect(after.checkout.lines).toHaveLength(0);
  expect(after.checkout.totals.totalCents).toBe(0);
});

/*
 * The same for one variant switched off rather than the whole product.
 *
 * Adding to a basket checked the variant; reading the basket back checked only
 * the product, so a size withdrawn while somebody shopped was still priced and
 * sold to them.
 */
test("a variant switched off after it was added drops out of the basket", async () => {
  const { variantId } = await published("Withdrawn size", 2000);
  const basket = await openBasket({ variantId, quantity: 1 });
  expect(basket.totals.totalCents).toBe(2000);

  const off = await app.request(
    `http://localhost/api/shop/variants/${variantId}`,
    { method: "PATCH", headers, body: JSON.stringify({ active: false }) },
  );
  expect(off.status).toBe(200);

  const after = (await (
    await storefront(`/api/shop/storefront/checkout/${basket.token}`)
  ).json()) as { checkout: View };
  expect(after.checkout.lines).toHaveLength(0);
  expect(after.checkout.totals.totalCents).toBe(0);
});

test("a price changed in the admin is the price the basket shows", async () => {
  const { variantId } = await published("Repriced", 1000);
  const basket = await openBasket({ variantId, quantity: 1 });
  expect(basket.totals.totalCents).toBe(1000);

  await db
    .update(shopVariants)
    .set({ priceCents: 1600 })
    .where(eq(shopVariants.id, variantId));

  const after = (await (
    await storefront(`/api/shop/storefront/checkout/${basket.token}`)
  ).json()) as { checkout: View };
  // Priced on every read. A checkout that stored its totals would keep quoting
  // yesterday's price, and the first anybody would know is a customer paying it.
  expect(after.checkout.totals.totalCents).toBe(1600);
});

test("another shop's product cannot be added to this shop's basket", async () => {
  const [theirs] = await db
    .insert(shopProducts)
    .values({
      organizationId: OTHER_ORG,
      name: "Theirs",
      slug: `theirs-${suffix}`,
      status: "published",
    })
    .returning();
  const [theirVariant] = await db
    .insert(shopVariants)
    .values({
      organizationId: OTHER_ORG,
      productId: theirs?.id ?? "",
      priceCents: 100,
    })
    .returning();

  const res = await storefront("/api/shop/storefront/checkout", {
    method: "POST",
    body: JSON.stringify({ variantId: theirVariant?.id, quantity: 1 }),
  });
  expect(res.status).toBe(400);

  await db
    .delete(shopVariants)
    .where(eq(shopVariants.id, theirVariant?.id ?? ""));
  await db.delete(shopProducts).where(eq(shopProducts.id, theirs?.id ?? ""));
});

test("a shop selling in two currencies charges the price it set, not a conversion", async () => {
  // A region makes the euro price the one a buyer in France is quoted.
  await db.execute(
    sql`insert into shop.regions (organization_id, name, currency, countries)
        values (${orgId}, ${`Europe ${suffix}`}, 'EUR', '["FR"]'::jsonb)`,
  );

  const { variantId } = await published("Sold abroad", 10_000);
  await app.request(`http://localhost/api/shop/variants/${variantId}/prices`, {
    method: "PUT",
    headers,
    // Not $100 converted — €89, because that is what the business decided to
    // charge. A price that moves with an exchange rate cannot go on a price
    // list, and rounding one into €91.37 looks like a mistake.
    body: JSON.stringify({ currency: "EUR", priceCents: 8900 }),
  });

  const basket = await openBasket({ variantId, quantity: 1, country: "FR" });
  expect(basket.totals.totalCents).toBe(8900);

  // And a buyer with no region still pays the shop's own currency price.
  const home = await openBasket({ variantId, quantity: 1 });
  expect(home.totals.totalCents).toBe(10_000);
});

test("a presale sells what does not exist yet, and stops at the run", async () => {
  // The thing a maker asks for first: take the orders now, make them in March.
  const { variantId } = await published("Print run", 4500, { stockQty: 0 });
  await app.request(`http://localhost/api/shop/variants/${variantId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      preorder: true,
      preorderLimit: 3,
      preorderEndsAt: "2027-03-14T00:00:00.000Z",
      preorderNote: "Ships from 14 March",
    }),
  });

  // Stock says none, and it sells anyway.
  const basket = await openBasket({ variantId, quantity: 2 });
  expect(basket.lines[0]?.quantity).toBe(2);

  const tooMany = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/lines`,
    { method: "POST", body: JSON.stringify({ variantId, quantity: 4 }) },
  );
  expect(tooMany.status).toBe(400);
  expect(((await tooMany.json()) as { error: string }).error).toContain(
    "presale",
  );

  // And the shopper is told when it ships, not how many are left.
  const shown = await storefront("/api/shop/storefront/products");
  const body = (await shown.json()) as {
    products: {
      name: string;
      variants: {
        available: boolean;
        preorder?: boolean;
        note?: string | null;
      }[];
    }[];
  };
  const listed = body.products.find((p) => p.name === "Print run");
  expect(listed?.variants[0]?.available).toBe(true);
  expect(listed?.variants[0]?.preorder).toBe(true);
  expect(listed?.variants[0]?.note).toBe("Ships from 14 March");
  expect(JSON.stringify(listed)).not.toContain("preorderLimit");
});

test("a presale that has ended sells nothing it does not have", async () => {
  const { variantId } = await published("Old run", 4500, { stockQty: 0 });
  await app.request(`http://localhost/api/shop/variants/${variantId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      preorder: true,
      preorderEndsAt: "2020-01-01T00:00:00.000Z",
    }),
  });

  // Refused outright: the window closed, and the stock behind it is zero.
  const res = await storefront("/api/shop/storefront/checkout", {
    method: "POST",
    body: JSON.stringify({ variantId, quantity: 1 }),
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toBe(
    "there are not enough left",
  );
});

test("a product bought elsewhere cannot be put in a basket", async () => {
  // A product with its own checkout is paid for elsewhere. A basket here
  // would take the money twice and leave two records disagreeing about what
  // was sold.
  const { productId, variantId } = await published("Paid for elsewhere", 4900);
  await app.request(`http://localhost/api/shop/products/${productId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      externalCheckoutUrl: "https://sentrello.com/buy",
    }),
  });

  const res = await storefront("/api/shop/storefront/checkout", {
    method: "POST",
    body: JSON.stringify({ variantId, quantity: 1 }),
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "elsewhere",
  );

  // And the storefront is told where it is bought, so it can offer the link
  // instead of an Add button.
  const listed = await storefront("/api/shop/storefront/products");
  const { products } = (await listed.json()) as {
    products: { name: string; externalCheckoutUrl: string | null }[];
  };
  expect(
    products.find((p) => p.name === "Paid for elsewhere")?.externalCheckoutUrl,
  ).toBe("https://sentrello.com/buy");
});

test("a checkout link that is not https is not stored", async () => {
  // It is a link a stranger is sent to from a public page: `javascript:` is
  // the obvious one to keep out, and plain http matters too. Refused by name
  // now, with the link already there kept: it used to be cleared, so the
  // product quietly became buyable here, and the edit answered 200.
  const { productId } = await published("Insecure", 100);

  const stored = async (url: string) => {
    const res = await app.request(
      `http://localhost/api/shop/products/${productId}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ externalCheckoutUrl: url }),
      },
    );
    expect(res.status, url).toBe(url.startsWith("https:") ? 200 : 400);
    const listed = await storefront("/api/shop/storefront/products");
    const { products } = (await listed.json()) as {
      products: { name: string; externalCheckoutUrl: string | null }[];
    };
    return products.find((p) => p.name === "Insecure")?.externalCheckoutUrl;
  };

  expect(await stored("https://sentrello.com/buy")).toBe(
    "https://sentrello.com/buy",
  );
  expect(await stored("javascript:alert(1)")).toBe("https://sentrello.com/buy");
  expect(await stored("http://example.test/buy")).toBe(
    "https://sentrello.com/buy",
  );
});

test("a sale applies with no code, and a code comes off what is left", async () => {
  const { variantId } = await published(`Sale item ${suffix}`, 10_000);

  // 20% off everything, no code: it applies to whoever turns up.
  const madeSale = await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({ code: null, kind: "percent", value: 2000 }),
  });
  expect(madeSale.status).toBe(201);
  // And a code worth another 10%.
  await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code: `TEN${suffix}`,
      kind: "percent",
      value: 1000,
    }),
  });

  const basket = await openBasket({ variantId, quantity: 1 });
  const onSale = (await (
    await storefront(`/api/shop/storefront/checkout/${basket.token}`)
  ).json()) as {
    checkout: { discount: { code: string | null; amountCents: number } | null };
  };
  // Nobody typed anything and it still came off. A shopper seeing a lower
  // total with nothing explaining it is a shopper who does not trust the page.
  expect(onSale.checkout.discount?.amountCents).toBe(2000);
  expect(onSale.checkout.discount?.code).toBeNull();

  const withCode = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/code`,
    {
      method: "POST",
      body: JSON.stringify({ code: `TEN${suffix}` }),
    },
  );
  expect(withCode.status).toBe(200);

  const both = (await (
    await storefront(`/api/shop/storefront/checkout/${basket.token}`)
  ).json()) as {
    checkout: { discount: { code: string | null; amountCents: number } | null };
  };
  // 2000 off the sale, then 10% of the remaining 8000 — not 10% of 10000.
  // Two discounts that both take their share of the original is a shop giving
  // away more than it meant to.
  expect(both.checkout.discount?.amountCents).toBe(2800);
  // Stored upper case, because a buyer types it off an email in whatever case
  // they like.
  expect(both.checkout.discount?.code).toBe(`TEN${suffix}`.toUpperCase());
});

/**
 * Exactly one class is the default, and the first one made is it.
 *
 * The tax editor was built on 2026-09-05 and this rule is the part of it that
 * can go wrong quietly: a product that names no class is taxed at the
 * default's rates, so two defaults or none is the difference between charging
 * tax and not. Nothing exercised it, because until that day nothing could
 * create a class from a screen at all.
 */
test("the first tax class is the default, and only one ever is", async () => {
  const make = (name: string, isDefault?: boolean) =>
    app.request("http://localhost/api/shop/tax/classes", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, ...(isDefault ? { isDefault } : {}) }),
    });

  const listed = async () => {
    const res = await app.request("http://localhost/api/shop/tax", { headers });
    const { classes } = (await res.json()) as {
      classes: { id: string; name: string; isDefault: boolean }[];
    };
    return classes;
  };

  const already = await listed();
  const first = await make(`Reduced ${suffix}`);
  expect(first.status).toBe(201);
  const { taxClass: reduced } = (await first.json()) as {
    taxClass: { id: string; isDefault: boolean };
  };

  // Only the very first class a shop makes is a default by default; this org
  // already has one from the test above, so this one is not.
  expect(reduced.isDefault).toBe(already.length === 0);

  // Asking for it moves it, rather than adding a second.
  const second = await make(`Zero ${suffix}`, true);
  expect(second.status).toBe(201);
  const { taxClass: zero } = (await second.json()) as {
    taxClass: { id: string };
  };

  const after = await listed();
  const defaults = after.filter((c) => c.isDefault);
  expect(defaults).toHaveLength(1);
  expect(defaults[0]?.id).toBe(zero.id);
});

test("two classes cannot share a name", async () => {
  const name = `Duplicate ${suffix}`;
  const first = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name }),
  });
  expect(first.status).toBe(201);

  const again = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name }),
  });
  expect(again.status).toBe(409);
});

/**
 * A storefront can tell which category a thing is in.
 *
 * The route has always taken `?category=` to filter and never said which
 * category anything was in — so a website wanting to group its own catalogue,
 * or offer the filter itself, had to fetch the whole shop once per category and
 * stitch the results together. A shop with eight categories made eight requests
 * to draw one page.
 */
test("the storefront is told which category a product is in", async () => {
  const made = await app.request("http://localhost/api/shop/categories", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Kitchen" }),
  });
  const { category } = (await made.json()) as { category: { id: string } };

  const { productId } = await published("A pan", 2400, {
    categoryId: category.id,
  });

  const res = await storefront("/api/shop/storefront/products");
  const { products } = (await res.json()) as {
    products: { id: string; categoryId: string | null }[];
  };
  const mine = products.find((p) => p.id === productId);
  expect(mine?.categoryId).toBe(category.id);

  // And the private numbers are still absent, which is the rule this route
  // exists to keep.
  expect(JSON.stringify(mine)).not.toContain("costCents");
});

/**
 * A code is checked when it is typed and never again.
 *
 * `viewCheckout` re-reads the row by id and hands its kind and value straight
 * to the arithmetic, so everything that made the code valid at the moment it
 * was typed — the end date, the switch, the redemption cap — stops mattering
 * once it is on a basket. A basket is long-lived by design: a weekend code
 * applied on Sunday was still taking money off on Wednesday, and the last
 * redemption of a capped code could be claimed by everyone holding a basket.
 *
 * The same read is what `placeOrder` prices the order from, so this is not
 * only a display: the order is written at the discounted total.
 */
test("a code that has stopped being valid stops coming off the basket", async () => {
  await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code: `weekend${suffix}`,
      kind: "percent",
      value: 2000,
    }),
  });

  const { variantId } = await published("Weekend thing", 5000);
  const basket = await openBasket({ variantId, quantity: 1 });
  const applied = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/code`,
    {
      method: "POST",
      body: JSON.stringify({ code: `WEEKEND${suffix}`.toUpperCase() }),
    },
  );
  const { checkout: withCode } = (await applied.json()) as { checkout: View };
  // Whatever else is on sale in this shop, the code itself is on the basket.
  expect(withCode.discount?.code).toBe(`WEEKEND${suffix}`.toUpperCase());
  const withIt = withCode.totals.discountCents;

  /*
   * The weekend ends — yesterday, because a window is days now.
   *
   * This used to set `endsAt` to a minute ago and expect the code to stop, which
   * asserted the old arithmetic: both ends were compared with `now`, so a sale
   * ending on the 15th stopped at the first second of the 15th and its last day
   * never happened. A shopkeeper typing a day under a field labelled "Ends"
   * means through that day, and a minute ago is still today.
   *
   * So the end moves to yesterday, and the line below this block checks the other
   * half — that "ends today" is still live — because an end date that silently
   * loses its final day is the fault this replaced.
   */
  await db
    .update(shopDiscounts)
    .set({ endsAt: new Date(Date.now() - 86_400_000) })
    .where(
      and(
        eq(shopDiscounts.organizationId, orgId),
        eq(shopDiscounts.code, `WEEKEND${suffix}`.toUpperCase()),
      ),
    );

  const later = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
  );
  const { checkout: after } = (await later.json()) as { checkout: View };
  expect(after.discount?.code ?? null).toBeNull();
  expect(after.totals.discountCents).toBeLessThan(withIt);

  // And a code ending *today* is still on the basket, all day.
  await db
    .update(shopDiscounts)
    .set({ endsAt: new Date() })
    .where(
      and(
        eq(shopDiscounts.organizationId, orgId),
        eq(shopDiscounts.code, `WEEKEND${suffix}`.toUpperCase()),
      ),
    );
  const reapplied = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/code`,
    {
      method: "POST",
      body: JSON.stringify({ code: `WEEKEND${suffix}`.toUpperCase() }),
    },
  );
  const { checkout: today } = (await reapplied.json()) as { checkout: View };
  expect(today.discount?.code).toBe(`WEEKEND${suffix}`.toUpperCase());
  expect(after.totals.totalCents).toBeGreaterThan(withCode.totals.totalCents);
});

/**
 * "Spend at least 25.00" means the 25.00 the shopper sees.
 *
 * A shop quoting gross — every shop in the UK and the EU — has a subtotal on
 * the view that is net of tax, and the code route was testing the minimum
 * against that while the running-sale path tested the same minimum against
 * the gross figure. So the two kinds of discount disagreed about the same
 * threshold, and a basket that plainly met it was told it was too small.
 */
test("a minimum spend is read against the figure the shopper sees", async () => {
  const restore = async (includeTax: boolean) =>
    app.request("http://localhost/api/shop/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        allowedOrigins: [STOREFRONT],
        currency: "USD",
        pricesIncludeTax: includeTax,
      }),
    });
  await restore(true);

  const madeClass = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Inclusive ${suffix}` }),
  });
  const { taxClass } = (await madeClass.json()) as { taxClass: { id: string } };
  await app.request("http://localhost/api/shop/tax/rates", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      taxClassId: taxClass.id,
      country: "US",
      region: "TX",
      ratePpm: 200_000,
    }),
  });
  const created = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Gross thing",
      priceCents: 2500,
      taxClassId: taxClass.id,
    }),
  });
  const { product, variant } = (await created.json()) as {
    product: { id: string };
    variant: { id: string };
  };
  await app.request(`http://localhost/api/shop/products/${product.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });
  await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code: `spend${suffix}`,
      kind: "fixed",
      value: 200,
      minSubtotalCents: 2500,
    }),
  });

  const basket = await openBasket({ variantId: variant.id, quantity: 1 });
  await storefront(`/api/shop/storefront/checkout/${basket.token}`, {
    method: "PATCH",
    body: JSON.stringify({
      email: "buyer@example.test",
      shippingAddress: { country: "US", region: "TX", line1: "1 Main St" },
    }),
  });
  const applied = await storefront(
    `/api/shop/storefront/checkout/${basket.token}/code`,
    {
      method: "POST",
      body: JSON.stringify({ code: `SPEND${suffix}`.toUpperCase() }),
    },
  );
  expect(applied.status).toBe(200);

  await restore(false);
});

/**
 * The words another repository reads, pinned where they are decided.
 *
 * A browser walk kept outside this repository asks the checkout what it
 * needs — `needsAddress`, `needsCountry`, `needsRegion` — and how it placed the
 * sale, `place.basis`, rather than reading a form on a screen. That was the
 * right move: three of the four times that walk rotted, it rotted on markup.
 * But it moved the problem rather than removing it. Nothing in this module
 * knew a downstream suite depended on those names, so renaming a field here
 * stays green here and fails four screens later over there, on a locator that
 * found nothing and cannot say why.
 *
 * Every other test in this file reads the checkout through a `View` cast,
 * which is a compile-time promise about an object this process made. It cannot
 * see a key renamed at the serialisation boundary, or a `place` that stopped
 * being sent. This one reads the JSON as JSON.
 */
test("the checkout states what it needs, in the words read elsewhere", async () => {
  const { variantId } = await published("Contract thing", 1000);
  const basket = await openBasket({ variantId, quantity: 1 });

  const res = await storefront(`/api/shop/storefront/checkout/${basket.token}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, unknown>;

  expect(
    Object.keys(body),
    "the response stopped wrapping in `checkout`",
  ).toContain("checkout");
  const checkout = body.checkout as Record<string, unknown>;

  const asked = "a browser walk in another repository reads this by name";
  for (const key of ["needsAddress", "needsCountry", "needsRegion"]) {
    expect(Object.keys(checkout), `${key}: ${asked}`).toContain(key);
    expect(typeof checkout[key], `${key} stopped being a boolean`).toBe(
      "boolean",
    );
  }

  const place = checkout.place as Record<string, unknown>;
  expect(place, `place: ${asked}`).toBeTruthy();
  for (const key of ["country", "region", "basis"]) {
    expect(Object.keys(place), `place.${key}: ${asked}`).toContain(key);
  }
  expect(
    ["counter", "delivery", "declared", "none"],
    "place.basis answered with a word nothing downstream knows",
  ).toContain(place.basis as string);

  // Money crosses this boundary as integer cents, the same as everywhere else.
  const totals = checkout.totals as Record<string, unknown>;
  for (const key of ["taxCents", "totalCents"]) {
    expect(Object.keys(totals), `totals.${key}: ${asked}`).toContain(key);
    expect(
      Number.isInteger(totals[key]),
      `totals.${key} is not an integer number of cents`,
    ).toBe(true);
  }
});

/**
 * And the four bases are still four.
 *
 * The check above can only say the basis it happened to get is a word the
 * downstream suite knows. A fifth one added to the union would pass it every
 * time until a sale reached it. Reading the declaration instead means the day
 * somebody adds `"estimated"` is the day this fails, with the list in hand.
 */
test("the place-of-supply bases are the four everything agrees on", async () => {
  const source = await Bun.file(`${import.meta.dir}/checkout.ts`).text();
  const declared = source.match(/basis:\s*((?:"[a-z]+"\s*\|\s*)*"[a-z]+")/);
  expect(
    declared,
    "the basis union is no longer declared on one line",
  ).toBeTruthy();
  const names = (declared?.[1] ?? "").match(/"[a-z]+"/g) ?? [];
  expect(
    names.map((n) => n.replaceAll('"', "")).sort(),
    "a basis was added or renamed — update the browser walk of the shop, which reads these by name, before landing this",
  ).toEqual(["counter", "declared", "delivery", "none"]);
});

/**
 * A rate filed under the state's full name taxed nobody.
 *
 * Four things reach this module carrying a place — a shopper's delivery
 * address, the country a download's buyer picks, the business's own location,
 * and the rate table itself. Three were cleaned through `normalisePlace`; the
 * fourth merely uppercased what somebody typed. So a shop owner who wrote
 * "Colorado" filed `COLORADO`, the checkout looked up `CO`, no row matched,
 * it fell through to a country-wide rate that did not exist, and every
 * Colorado order went out with no tax on it at all.
 *
 * Quiet, too: nothing failed, no rate was zero, and the only sign was a tax
 * line missing from orders somebody would have to add up by hand to notice.
 */
test("a rate filed under a state's full name still taxes that state", async () => {
  const created = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Written out ${suffix}` }),
  });
  const { taxClass: cls } = (await created.json()) as {
    taxClass: { id: string };
  };

  const put = await app.request("http://localhost/api/shop/tax/rates", {
    method: "PUT",
    headers,
    // What somebody types when there is no list to choose from.
    body: JSON.stringify({
      taxClassId: cls.id,
      country: "us",
      region: "Colorado",
      ratePpm: 29_000,
    }),
  });
  expect(put.status).toBe(200);
  expect((await put.json()) as object).toMatchObject({
    country: "US",
    region: "CO",
  });

  const { variantId } = await published(`Shelf ${suffix}`, 100_000, {
    taxClassId: cls.id,
  });
  const basket = await openBasket({ variantId, quantity: 1 });
  const priced = await storefront(
    `/api/shop/storefront/checkout/${basket.token}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        shippingAddress: {
          name: "A buyer",
          line1: "1 Main St",
          city: "Denver",
          region: "CO",
          postcode: "80202",
          country: "US",
        },
      }),
    },
  );
  const { checkout } = (await priced.json()) as { checkout: View };
  /*
   * Against the line's own net rather than a fixed figure: an earlier test in
   * this file leaves an automatic discount behind, and what is being held
   * here is that Colorado's 2.9% was applied at all. It used to be nothing.
   */
  const totals = checkout.totals;
  const taxable = (totals?.subtotalCents ?? 0) - (totals?.discountCents ?? 0);
  expect(totals?.taxCents).toBe(Math.round(taxable * 0.029));
  expect(totals?.taxCents).toBeGreaterThan(0);
});

/**
 * Saving a country's rate again changes the rate the checkout charges.
 *
 * The save leaned on a unique key that includes the region, and a
 * country-wide rate has none — Postgres does not count two nulls as the same,
 * so a second save never conflicted. It added a row, answered with the new
 * rate, and the checkout went on charging the first row it found: the old one.
 * A place already holding two rows is put right by its next save.
 */
test("a country-wide rate saved twice is one rate, the second one", async () => {
  const created = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Twice ${suffix}` }),
  });
  const { taxClass: cls } = (await created.json()) as {
    taxClass: { id: string };
  };
  const save = (ratePpm: number) =>
    app.request("http://localhost/api/shop/tax/rates", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        taxClassId: cls.id,
        country: "DE",
        region: null,
        ratePpm,
      }),
    });
  const rows = () =>
    db
      .select({ ratePpm: shopTaxRates.ratePpm })
      .from(shopTaxRates)
      .where(eq(shopTaxRates.taxClassId, cls.id));

  expect((await save(190_000)).status).toBe(200);
  expect((await save(70_000)).status).toBe(200);
  expect(await rows()).toEqual([{ ratePpm: 70_000 }]);

  // One duplicated before this was fixed is corrected by the next save.
  await db.insert(shopTaxRates).values({
    organizationId: orgId,
    taxClassId: cls.id,
    country: "DE",
    region: null,
    ratePpm: 160_000,
    rateBp: 1600,
  });
  expect((await save(190_000)).status).toBe(200);
  expect((await rows()).map((r) => r.ratePpm)).toEqual([190_000, 190_000]);
});

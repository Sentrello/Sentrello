import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import {
  COUNTER_PLACE_UNKNOWN,
  counterTaxProblem,
  createCheckout,
  setLine,
  viewCheckout,
} from "./checkout";
import shopModule from "./index";
import { defaultWarehouse } from "./inventory";
import { placeOrder } from "./orders";
import { shopSettings } from "./schema";
import { shopWarehouses } from "./schema-inventory";
import {
  shopCheckoutLines,
  shopCheckouts,
  shopOrderLines,
  shopOrders,
} from "./schema-sales";

/**
 * Where a sale happens, which is the whole of what tax depends on.
 *
 * A sale over a counter is taxed where the shop is; a sale that is posted is
 * taxed where it is posted to. The till carries no customer address at all —
 * correctly, because an in-person sale does not need one — and the shop used
 * to read the address off the basket anyway, find nothing, and charge no tax.
 * Every counter sale in the UK, the EU and Canada went out zero-rated, which
 * is not a rounding error in any of the three: it is the whole rate, and it is
 * the business's filing that is wrong at the end of the quarter.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `place-${suffix}@example.test`;
const STOREFRONT = `https://place-${suffix}.example.test`;

const app = registerForTest(shopModule);

let orgId: string;
let headers: Headers;
let warehouseId: string;
let variantId: string;
/** A download: nothing is posted, so nothing needs an address. */
let downloadVariantId: string;
/** $20.00 of something physical, priced so the tax lands on half a cent. */
let smallVariantId: string;

/** $200.00, chosen so every rate below lands on a whole cent. */
const PRICE = 20_000;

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
    body: { name: `Place ${suffix}`, slug: `place-${suffix}` },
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
      currency: "GBP",
      // Net prices with tax added, so every figure below is the tax itself
      // rather than a share of a gross one. Which way round a shop quotes is
      // its own setting and is tested where that setting lives.
      pricesIncludeTax: false,
    }),
  });

  warehouseId = await defaultWarehouse(orgId);

  /*
   * One class, and a rate per place the shop might be standing in. These are
   * the real combined rates a business would type: the UK's 20% VAT, British
   * Columbia's 5% GST with its 7% PST beside it, Quebec's 5% GST with QST at
   * 9.975%, and New York City's 8.875%.
   */
  const made = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Standard ${suffix}` }),
  });
  const { taxClass } = (await made.json()) as { taxClass: { id: string } };

  for (const rate of [
    { country: "GB", region: null, ratePpm: 200_000 },
    { country: "CA", region: "BC", ratePpm: 120_000 },
    { country: "CA", region: "QC", ratePpm: 149_750 },
    { country: "US", region: "NY", ratePpm: 88_750 },
  ]) {
    await app.request("http://localhost/api/shop/tax/rates", {
      method: "PUT",
      headers,
      body: JSON.stringify({ taxClassId: taxClass.id, ...rate }),
    });
  }

  const product = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Counter thing",
      priceCents: PRICE,
      taxClassId: taxClass.id,
    }),
  });
  const created = (await product.json()) as {
    product: { id: string };
    variant: { id: string };
  };
  await app.request(
    `http://localhost/api/shop/products/${created.product.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ status: "published" }),
    },
  );
  variantId = created.variant.id;

  /*
   * Two more things to sell, because whether an address is needed is a
   * question about what is in the basket.
   */
  for (const spec of [
    { name: "A download", priceCents: 1_500, kind: "digital" },
    { name: "A small thing", priceCents: 2_000, stockQty: 5 },
  ]) {
    const made = await app.request("http://localhost/api/shop/products", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...spec, taxClassId: taxClass.id }),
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
    if (spec.kind === "digital") downloadVariantId = body.variant.id;
    else smallVariantId = body.variant.id;
  }
});

afterAll(async () => {
  // The orders the tests below place, and their children. They hang off an
  // order rather than the organization, so they go first and by their parent.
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

/** Where the counter stands, as a business would set it on its location. */
async function shopStandsIn(
  country: string | null,
  region: string | null,
): Promise<void> {
  await db
    .update(shopWarehouses)
    .set({ country, region })
    .where(eq(shopWarehouses.id, warehouseId));
  await db
    .update(schema.organizations)
    .set({ countryCode: null, region: null })
    .where(eq(schema.organizations.id, orgId));
}

/** One item rung up at the counter: no customer, no address, no email. */
async function overTheCounter() {
  await resetRateLimits();
  const checkout = await createCheckout(orgId, { inPerson: true });
  const added = await setLine(checkout, variantId, 1);
  expect(added).toEqual({ ok: true });
  const view = await viewCheckout(checkout);
  if (!view) throw new Error("the basket vanished");
  return view;
}

test("a counter sale in a UK shop is charged VAT where the shop is", async () => {
  await shopStandsIn("GB", null);
  const view = await overTheCounter();

  // 20% of £200.00. This returned 0 before the shop knew where its counter
  // was, and a zero-rated till is a VAT return the business cannot file.
  expect(view.totals.taxCents).toBe(4_000);
  expect(view.totals.totalCents).toBe(24_000);
  expect(view.ready).toBe(true);
});

test("a Canadian counter sale carries GST and the province's own tax", async () => {
  await shopStandsIn("CA", "BC");
  const view = await overTheCounter();

  // 5% GST and 7% PST, as one combined 12% — which is what the shop's tax
  // model can say, and what is charged. The till splits it back into two lines
  // for the receipt, because that is what a customer expects to read; the
  // posting stays this one figure at this one rate.
  expect(view.totals.taxCents).toBe(2_400);
  expect(view.totals.totalCents).toBe(22_400);
});

test("Quebec's QST lands on the cent, not on the nearest basis point", async () => {
  await shopStandsIn("CA", "QC");
  const view = await overTheCounter();

  // 5% GST + 9.975% QST = 14.975%, and $200.00 of it is exactly $29.95.
  // Basis points would have made it 14.98% and $29.96, over on every sale.
  expect(view.totals.taxCents).toBe(2_995);
  expect(view.totals.totalCents).toBe(22_995);
});

test("a US counter sale is taxed in the state the counter is in", async () => {
  await shopStandsIn("US", "NY");
  const view = await overTheCounter();

  // 8.875%: over a counter, every US state sources the sale to the seller's
  // own location. Origin and destination sourcing only ever differed for
  // something being shipped somewhere.
  expect(view.totals.taxCents).toBe(1_775);
});

/**
 * A counter standing in a country that taxes by state, and no state recorded.
 *
 * The same silent zero from the shop's own side of the counter. A US location
 * with no state on it matched no rate, fell through to a country-wide row that
 * did not exist, and rang every sale through at nothing.
 */
test("a counter that has not said which state it is in refuses to guess", async () => {
  await shopStandsIn("US", null);
  const checkout = await createCheckout(orgId, { inPerson: true });
  await setLine(checkout, variantId, 1);
  const view = await viewCheckout(checkout);

  const complaint = COUNTER_PLACE_UNKNOWN;
  expect(view?.problems).toContain(complaint);
  expect(view?.ready).toBe(false);
  expect(await placeOrder(checkout)).toEqual({ error: complaint });
  // And the till is told when it opens, before anything is rung up.
  expect(await counterTaxProblem(orgId)).toBe(complaint);
});

/**
 * A Montreal business that said its province once, in Settings.
 *
 * The till read the province off the Shop location alone. With that empty it
 * quoted GST only, $105.00 on a $100 item, and refused when the cash came.
 */
test("a location with no province uses the business's own", async () => {
  await shopStandsIn("CA", null);
  await db
    .update(schema.organizations)
    .set({ countryCode: "CA", region: "QC" })
    .where(eq(schema.organizations.id, orgId));
  const view = await overTheCounter();

  // GST and QST, 14.975% of $200.00.
  expect(view.totals.taxCents).toBe(2_995);
  expect(view.ready).toBe(true);
  expect(await counterTaxProblem(orgId)).toBeNull();

  // A business in another country lends the location nothing.
  await db
    .update(schema.organizations)
    .set({ countryCode: "US", region: "NY" })
    .where(eq(schema.organizations.id, orgId));
  expect(await counterTaxProblem(orgId)).toBe(COUNTER_PLACE_UNKNOWN);
  await db
    .update(schema.organizations)
    .set({ countryCode: null, region: null })
    .where(eq(schema.organizations.id, orgId));
});

test("an online sale is still taxed where the customer is, not where the shop is", async () => {
  await shopStandsIn("GB", null);
  await resetRateLimits();

  const checkout = await createCheckout(orgId, {});
  await setLine(checkout, variantId, 1);
  await db
    .update(shopCheckouts)
    .set({
      email: "buyer@example.test",
      shippingAddress: { country: "US", region: "NY", city: "New York" },
    })
    .where(eq(shopCheckouts.id, checkout.id));
  const [reread] = await db
    .select()
    .from(shopCheckouts)
    .where(eq(shopCheckouts.id, checkout.id));
  if (!reread) throw new Error("the basket vanished");

  const view = await viewCheckout(reread);
  // New York's 8.875%, not the British shop's 20%. Distance selling is taxed
  // where it arrives; only the counter is taxed where it stands.
  expect(view?.totals.taxCents).toBe(1_775);
});

test("a shop that has not said where it is refuses to guess", async () => {
  await shopStandsIn(null, null);
  await resetRateLimits();
  const checkout = await createCheckout(orgId, { inPerson: true });
  await setLine(checkout, variantId, 1);
  const view = await viewCheckout(checkout);

  // Not zero. A shop with tax rates configured and no address of its own
  // cannot know which of them applies, and charging nothing is the one answer
  // that is wrong everywhere and visible nowhere.
  const complaint =
    "the shop has no address of its own, so the tax on a counter sale cannot be worked out";
  expect(view?.ready).toBe(false);
  expect(view?.problems).toContain(complaint);

  // And the till is stopped rather than merely warned: the tender places the
  // order through this, and it says the same sentence back.
  expect(await placeOrder(checkout)).toEqual({ error: complaint });
});

/* ------------------------------------------------------------------ *
 * Where a posted order is going, which is a question the shop has to
 * ask before it takes the money and not after.
 * ------------------------------------------------------------------ */

/** What the basket says, and what the payment says back. */
const NO_ADDRESS = "a delivery address is needed before this can be paid for";

/** A basket opened from a website: an email, a line, and no address yet. */
async function online(variant: string) {
  await resetRateLimits();
  const checkout = await createCheckout(orgId, {
    email: "buyer@example.test",
  });
  expect(await setLine(checkout, variant, 1)).toEqual({ ok: true });
  return reread(checkout.id);
}

/** The basket as the next page load would find it. */
async function reread(id: string) {
  const [row] = await db
    .select()
    .from(shopCheckouts)
    .where(eq(shopCheckouts.id, id));
  if (!row) throw new Error("the basket vanished");
  return row;
}

/**
 * A parcel with nowhere to send it, paid for anyway.
 *
 * The address block was drawn only when the basket already had a country —
 * delivery rates are found by zone, a zone is found by country, and "are there
 * rates" was standing in for "does this need an address". So the question was
 * never asked, `ready` came back true, and the shop took the money for
 * something it could not post. No tax on it either, because tax on a posted
 * order follows the destination and there was no destination.
 */
test("a parcel with nowhere to send it is refused rather than charged for", async () => {
  const checkout = await online(variantId);
  const view = await viewCheckout(checkout);

  // Asked on the first draw of the page, before anybody has typed anything.
  expect(view?.needsAddress).toBe(true);
  expect(view?.ready).toBe(false);
  expect(view?.problems).toContain(NO_ADDRESS);
  // And nothing has been charged in tax, which is the state it used to be
  // paid in.
  expect(view?.totals.taxCents).toBe(0);

  // The payment says the same sentence rather than going through: the button
  // is only a button, and the till, the API and a script all reach this.
  expect(await placeOrder(checkout)).toEqual({ error: NO_ADDRESS });
});

/**
 * A download is not posted, so nobody is asked for their street — and is still
 * asked which country they are in.
 *
 * The other half of the same rule, and the reason the fix is the product's own
 * kind rather than "always ask": six fields of friction in front of a £15 file
 * is the checkout somebody abandons. But a supply with no address at all also
 * had no place, and therefore no tax, which is wrong wherever VAT follows the
 * customer. One dropdown is what a download needs: less than a parcel, and
 * more than nothing. What the country is worth is tested where it belongs, in
 * `digital-place.test.ts`.
 */
test("a download needs no address, but does need a country", async () => {
  const checkout = await online(downloadVariantId);
  const view = await viewCheckout(checkout);

  expect(view?.needsAddress).toBe(false);
  expect(view?.needsCountry).toBe(true);
  expect(view?.problems).toEqual([
    "the country you are in is needed before this can be paid for",
  ]);
  expect(view?.ready).toBe(false);

  await db
    .update(shopCheckouts)
    .set({ billingAddress: { country: "GB" } })
    .where(eq(shopCheckouts.id, checkout.id));

  const said = await reread(checkout.id);
  const after = await viewCheckout(said);
  expect(after?.needsAddress).toBe(false);
  expect(after?.ready).toBe(true);
  // 20% of £15.00, charged where the customer is rather than not at all.
  expect(after?.totals.taxCents).toBe(300);

  const placed = await placeOrder(said);
  if ("error" in placed) throw new Error(placed.error);
  expect(placed.order.status).toBe("pending");
  expect(placed.order.shippingAddress).toBeNull();
  expect(placed.order.taxCountry).toBe("GB");
  expect(placed.order.totalCents).toBe(1_800);
});

/**
 * The total moves when the address is given, and the moved figure is charged.
 *
 * A posted order is taxed where it arrives. So the price before an address is
 * genuinely not the price after one — that is the tax rule working, not a
 * surprise — and what has to be true is that the shopper sees the new figure
 * on the button before they press it, and that the order is written for the
 * same number.
 */
test("a posted order is taxed where it is going, to the cent", async () => {
  const checkout = await online(smallVariantId);

  const before = await viewCheckout(checkout);
  expect(before?.totals.totalCents).toBe(2_000);
  expect(before?.totals.taxCents).toBe(0);
  expect(before?.ready).toBe(false);

  await db
    .update(shopCheckouts)
    .set({
      shippingAddress: {
        name: "A Buyer",
        line1: "1 Example Street",
        city: "New York",
        region: "NY",
        postalCode: "10001",
        country: "US",
      },
    })
    .where(eq(shopCheckouts.id, checkout.id));

  const after = await viewCheckout(await reread(checkout.id));
  /*
   * $20.00 at New York City's 8.875% is 177.5 cents, and half a cent has to
   * go somewhere. A rate a business really types, on a price where the
   * rounding decides the answer rather than decorating it — 177 would be a
   * cent short on every sale, and basis points cannot say 8.875% at all.
   */
  expect(after?.totals.taxCents).toBe(178);
  expect(after?.totals.totalCents).toBe(2_178);
  expect(after?.ready).toBe(true);

  const placed = await placeOrder(await reread(checkout.id));
  if ("error" in placed) throw new Error(placed.error);
  // The figure on the button is the figure on the order.
  expect(placed.order.taxCents).toBe(178);
  expect(placed.order.totalCents).toBe(2_178);
  expect(placed.order.shippingAddress?.country).toBe("US");
});

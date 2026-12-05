import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, secrets } from "@sentrello/module-sdk";
import shopModule from "./index";
import { accountUrlFor, appendAccountLink, applyPaymentEvent } from "./orders";
import { shopRegions, shopSettings, shopVariants } from "./schema";
import { shopStock } from "./schema-inventory";
import { shopCheckouts, shopOrderLines, shopOrders } from "./schema-sales";

/**
 * Money: connecting a processor, placing an order, and what happens when the
 * processor says something.
 *
 * The processor itself is a stand-in — this suite is about our half — but
 * everything else is real: a real database, the real ledger, the real stock
 * arithmetic and the real order lifecycle.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `orders-${suffix}@example.test`;
// Unique per run: a crashed run that leaves rows behind must not be the shop
// the next run's storefront resolves to.
const STOREFRONT = `https://orders-${suffix}.example.test`;

process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);

let orgId: string;
let headers: Headers;

const shopper = { origin: STOREFRONT, "content-type": "application/json" };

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
    body: { name: `Orders ${suffix}`, slug: `orders-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const saved = await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ allowedOrigins: [STOREFRONT], currency: "USD" }),
  });
  if (!saved.ok) {
    throw new Error(
      `settings did not save: ${saved.status} ${await saved.text()}`,
    );
  }
});

afterAll(async () => {
  // Checkout lines hang off checkouts rather than the organization, so they
  // go by their parent.
  await db.execute(
    sql`delete from shop.checkout_lines where checkout_id in
        (select id from shop.checkouts where organization_id = ${orgId})`,
  );
  for (const table of [
    "order_events",
    "fulfillments",
    "downloads",
    "checkouts",
    // The two codes this file posts. Left behind, they are the one kind of
    // leftover the platform can still reach without naming an organization:
    // a sale carries a window, and every sweep asks what is due across all of
    // them. Forty-four of them had collected here.
    "discounts",
    // shop.payment_accounts is gone — migration 0004 carried its rows onto
    // the shared table and dropped it.
    "variants",
    "products",
  ]) {
    await db.execute(
      sql`delete from shop.${sql.raw(table)} where organization_id = ${orgId}`,
    );
  }
  const orders = await db
    .select({ id: shopOrders.id })
    .from(shopOrders)
    .where(eq(shopOrders.organizationId, orgId));
  for (const order of orders) {
    await db.delete(shopOrderLines).where(eq(shopOrderLines.orderId, order.id));
  }
  await db.delete(shopOrders).where(eq(shopOrders.organizationId, orgId));
  await db.delete(shopSettings).where(eq(shopSettings.organizationId, orgId));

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

/**
 * What the shop would sell right now: on the shelf, less what orders hold.
 *
 * Stock moved off the variant and into rows per location, so this reads what
 * the storefront reads rather than a column that no longer decides anything.
 */
async function free(variantId: string): Promise<number | null> {
  const { freeToSell } = await import("./inventory");
  const seen = await freeToSell(variantId);
  return seen.tracked ? seen.available : null;
}

/** On the shelf, whatever is spoken for. */
async function onShelf(variantId: string): Promise<number> {
  const { freeToSell } = await import("./inventory");
  return (await freeToSell(variantId)).onHand;
}

async function published(name: string, priceCents: number, stockQty?: number) {
  const created = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, priceCents, stockQty }),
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

/** A basket ready to be paid for: a line, an email and an address. */
async function readyBasket(
  variantId: string,
  quantity = 1,
  /**
   * Which shopper this is.
   *
   * The storefront limits baskets per address and is right to — it is the door
   * a bot knocks on. Four different customers are four different addresses, and
   * nginx is what fills this header in front of a real instance.
   */
  from?: string,
): Promise<string> {
  const who = from ? { ...shopper, "x-real-ip": from } : shopper;
  const opened = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: who,
      body: JSON.stringify({ variantId, quantity }),
    },
  );
  const parsed = (await opened.json()) as { checkout?: { token: string } };
  // A refusal here is the interesting failure, so say what it was rather than
  // dying on an undefined token three lines later.
  if (!parsed.checkout) {
    throw new Error(
      `basket refused: ${opened.status} ${JSON.stringify(parsed)}`,
    );
  }
  const checkout = parsed.checkout;

  await app.request(
    `http://localhost/api/shop/storefront/checkout/${checkout.token}`,
    {
      method: "PATCH",
      headers: who,
      body: JSON.stringify({
        email: "buyer@example.test",
        shippingAddress: {
          name: "A Buyer",
          country: "US",
          region: "TX",
          line1: "1 Main St",
        },
      }),
    },
  );
  return checkout.token;
}

/**
 * Stores a connection the way Settings → Connections does.
 *
 * Written straight to the shared table rather than through the Shop's own
 * routes, because the Shop no longer has any: a business connects a processor
 * once, for the whole instance, and the Shop reads what is there. What that
 * screen refuses — an untested key going live, a change that quietly leaves
 * the old one switched on — is tested where it lives, in Core's settings
 * module.
 */
async function connect(
  provider: "stripe" | "paypal",
  mode: "test" | "live",
  { enabled = false } = {},
) {
  await db
    .insert(schema.paymentAccounts)
    .values({
      organizationId: orgId,
      provider,
      mode,
      publicKey: "pk_test_visible",
      secretKey: secrets.seal(
        mode === "test" ? "sk_test_abcdef4242" : "sk_live_abcdef4242",
      ),
      webhookSecret: secrets.seal("whsec_something"),
      secretHint: "4242",
      enabled,
      lastTestOk: true,
      lastTestedAt: new Date(),
    })
    .onConflictDoNothing();
  if (enabled) {
    await db
      .update(schema.paymentAccounts)
      .set({ enabled: false })
      .where(eq(schema.paymentAccounts.organizationId, orgId));
    await db
      .update(schema.paymentAccounts)
      .set({ enabled: true })
      .where(
        and(
          eq(schema.paymentAccounts.organizationId, orgId),
          eq(schema.paymentAccounts.provider, provider),
          eq(schema.paymentAccounts.mode, mode),
        ),
      );
  }
}

/**
 * The Shop kept its own connection until 2026-08-28, and copied anything it
 * still held onto the shared table at every boot. That copy is a migration
 * now — `0004_shop_stops_keeping_its_own_processor` — which does it once and
 * then drops the table.
 *
 * These build the old shape by hand, because the table no longer exists to be
 * inserted into, and then run the real migration file. A business that has not
 * updated since before 0.14.1 gets exactly one pass at this, so it has to be
 * right the first time: there is no second boot to catch what it missed.
 */
const carryOver = readFileSync(
  join(
    import.meta.dir,
    "../drizzle/0004_shop_stops_keeping_its_own_processor.sql",
  ),
  "utf8",
);

/** The table as it was, so the migration has something to find. */
async function legacyTableWith(row: {
  provider: string;
  mode: string;
  publicKey?: string;
  secretKey: string;
  webhookSecret: string;
  secretHint?: string;
  enabled: boolean;
}): Promise<void> {
  await db.execute(sql`create schema if not exists shop`);
  await db.execute(sql`
    create table if not exists shop.payment_accounts (
      id uuid primary key default gen_random_uuid(),
      organization_id text not null,
      provider text not null,
      mode text not null default 'test',
      public_key text,
      secret_key text,
      webhook_secret text,
      secret_hint text,
      enabled boolean not null default false,
      last_tested_at timestamp,
      last_test_ok boolean,
      created_at timestamp not null default now()
    )`);
  await db.execute(sql`
    insert into shop.payment_accounts
      (organization_id, provider, mode, public_key, secret_key, webhook_secret, secret_hint, enabled)
    values (${orgId}, ${row.provider}, ${row.mode}, ${row.publicKey ?? null},
            ${row.secretKey}, ${row.webhookSecret}, ${row.secretHint ?? null}, ${row.enabled})`);
}

test("a connection the shop already had is carried onto the shared one", async () => {
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  await legacyTableWith({
    provider: "stripe",
    mode: "test",
    publicKey: "pk_test_fromtheshop",
    secretKey: secrets.seal("sk_test_fromtheshop"),
    webhookSecret: secrets.seal("whsec_fromtheshop"),
    secretHint: "shop",
    enabled: true,
  });

  await db.execute(sql.raw(carryOver));

  const [moved] = await db
    .select()
    .from(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  expect(moved?.publicKey).toBe("pk_test_fromtheshop");
  // The keys came across usable, not just present.
  expect(secrets.open(moved?.secretKey ?? "")).toBe("sk_test_fromtheshop");

  // Switched off. Somebody turns it on once they have seen which it is —
  // silently taking real money with keys nobody re-confirmed is the one
  // outcome worth refusing.
  expect(moved?.enabled).toBe(false);

  // And the table is gone, so nothing can be written there believing it
  // matters.
  const left = await db.execute(
    sql`select to_regclass('shop.payment_accounts') is null as gone`,
  );
  expect(JSON.stringify(left)).toContain("true");
});

test("a connection made in Settings wins over the one the shop remembers", async () => {
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));

  // PayPal, chosen on Settings and live.
  await connect("paypal", "test", { enabled: true });
  // Stripe, remembered by the Shop from before, also marked live there.
  await legacyTableWith({
    provider: "stripe",
    mode: "test",
    secretKey: secrets.seal("sk_test_old"),
    webhookSecret: secrets.seal("whsec_old"),
    enabled: true,
  });

  await db.execute(sql.raw(carryOver));

  /**
   * Exactly one, or there are two answers to "which keys did that charge use".
   * The one on Settings is the one somebody chose most recently and on
   * purpose, so the Shop's is not copied at all where a live one exists.
   */
  const live = await db
    .select()
    .from(schema.paymentAccounts)
    .where(
      and(
        eq(schema.paymentAccounts.organizationId, orgId),
        eq(schema.paymentAccounts.enabled, true),
      ),
    );
  expect(live).toHaveLength(1);
  expect(live[0]?.provider).toBe("paypal");
});

test("a shop with no connection says so rather than taking an order", async () => {
  // The shared table is where the Shop looks now; switching off its own old
  // row would leave a live connection here and take the order anyway.
  await db
    .update(schema.paymentAccounts)
    .set({ enabled: false })
    .where(eq(schema.paymentAccounts.organizationId, orgId));

  const { variantId } = await published("Unsellable", 1500, 5);
  const token = await readyBasket(variantId);

  const res = await app.request(
    `http://localhost/api/shop/storefront/checkout/${token}/pay`,
    { method: "POST", headers: shopper },
  );
  expect(res.status).toBe(503);

  // And nothing was written: no half-order, and the stock is untouched.
  const orders = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.organizationId, orgId));
  expect(orders).toHaveLength(0);
  // Nothing was claimed, so nothing is spoken for.
  expect(await free(variantId)).toBe(5);
});

/**
 * A variant that has been ordered is retired, never deleted.
 *
 * An order line copies the name, the SKU and the price paid, so a past order
 * reads correctly whatever happens afterwards. What it does not copy is the
 * link back — restocking a refund looks the variant up by id — so deleting one
 * that has sold leaves a refund that cannot put the goods back on the shelf.
 *
 * The route was written without this check and was reachable from no screen,
 * which was the only thing protecting it. It is checked here rather than left
 * to the button, because the next screen to call it will not know.
 */
test("a variant that has been ordered cannot be deleted", async () => {
  const { productId, variantId } = await published("Ordered once", 1500, 4);

  // A second variant, so the "a product needs at least one" rule is not what
  // does the refusing and this test proves nothing. Written straight in:
  // variants are generated from a product's options, and going the long way
  // round would make this a test about that instead.
  await db.insert(shopVariants).values({
    organizationId: orgId,
    productId,
    sku: `SECOND-${crypto.randomUUID().slice(0, 8)}`,
    priceCents: 1500,
    active: true,
  });

  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  const refused = await app.request(
    `http://localhost/api/shop/variants/${variantId}`,
    { method: "DELETE", headers },
  );
  expect(refused.status).toBe(409);
  expect((await refused.json()) as { error: string }).toMatchObject({
    error: expect.stringContaining("retire it instead"),
  });

  // And it is still there, rather than refused after being removed.
  const still = await db
    .select({ id: shopVariants.id })
    .from(shopVariants)
    .where(eq(shopVariants.id, variantId));
  expect(still).toHaveLength(1);
});

test("an order is placed unpaid, holds its stock, and posts nothing yet", async () => {
  const { variantId } = await published("Held", 2500, 3);
  const token = await readyBasket(variantId, 2);

  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  expect(placed.order.status).toBe("pending");
  expect(placed.order.totalCents).toBe(5000);
  expect(placed.order.number).toMatch(/^S-\d+$/);

  // Claimed now: the alternative sells the last one to three people who all
  // reach a payment page. The goods are still on the shelf — they leave when
  // somebody packs them — but nobody else may be promised them.
  expect(await free(variantId)).toBe(1);
  expect(await onShelf(variantId)).toBe(3);

  // Nothing in the books until money moves.
  const entries = await db.execute(
    sql`select count(*)::int as n from journal_entries where organization_id = ${orgId}`,
  );
  expect((entries as unknown as { n: number }[])[0]?.n).toBe(0);
});

test("a paid event posts a balanced entry, and a repeat does not post twice", async () => {
  const { variantId } = await published("Sold", 4000, 10);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  const first = await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: "evt_1",
  });
  expect(first.applied).toBe(true);

  const [paid] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(paid?.status).toBe("paid");
  expect(paid?.paidCents).toBe(4000);

  // Dr Cash 4000 / Cr Income 4000, and it balances or postJournalEntry throws.
  const lines = (await db.execute(
    sql`select sum(debit_cents)::int as debits, sum(credit_cents)::int as credits
        from journal_lines jl join journal_entries je on je.id = jl.entry_id
        where je.organization_id = ${orgId} and je.source = ${`shop-order:${placed.order.id}`}`,
  )) as unknown as { debits: number; credits: number }[];
  expect(lines[0]?.debits).toBe(4000);
  expect(lines[0]?.credits).toBe(4000);

  // Providers retry. A second "paid" that posted again would overstate income
  // silently, which is the worst kind of accounting bug.
  const again = await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: "evt_1",
  });
  expect(again.applied).toBe(false);

  const entries = (await db.execute(
    sql`select count(*)::int as n from journal_entries
        where organization_id = ${orgId} and source = ${`shop-order:${placed.order.id}`}`,
  )) as unknown as { n: number }[];
  expect(entries[0]?.n).toBe(1);

  // And the buyer became a contact, so the sale shows where the business looks.
  const contacts = (await db.execute(
    sql`select count(*)::int as n from contacts where organization_id = ${orgId} and email = 'buyer@example.test'`,
  )) as unknown as { n: number }[];
  expect(contacts[0]?.n).toBe(1);

  /*
   * And the sale is placed, which is what a VAT return reads.
   *
   * The order has carried the country, the region, the basis and the
   * evidence since that column was added — and nothing wrote them into
   * `sale_places`, which is where the returns look. `recordSalePlace` had
   * one caller in the product, on the invoice path, and the shop posts
   * straight to the ledger without raising an invoice. So every shop order
   * reached the OSS return unplaced and was dropped from it, and the till
   * inherited that because a counter sale is a shop order.
   *
   * Keyed by the same ledger source as the entry above, so the return and
   * the books are reading one sale.
   */
  const placedRows = (await db.execute(
    sql`select country, basis from sale_places
        where organization_id = ${orgId}
          and source = ${`shop-order:${placed.order.id}`}`,
  )) as unknown as { country: string; basis: string }[];
  expect(placedRows).toHaveLength(1);
  expect(placedRows[0]?.country).toBe(String(paid?.taxCountry));

  // And a retried webhook leaves one row, not a second supply in the return.
  expect(
    (
      (await db.execute(
        sql`select count(*)::int as n from sale_places
            where organization_id = ${orgId}
              and source = ${`shop-order:${placed.order.id}`}`,
      )) as unknown as { n: number }[]
    )[0]?.n,
  ).toBe(1);
});

test("an order taxed at a three-decimal rate totals to the exact cent and books balance", async () => {
  // New York City's 8.875%, which basis points cannot carry: on a $1,000
  // chair the tax is $88.75 exactly, where the nearest basis point (8.88%)
  // would have charged $88.80.
  const created = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Standard ${suffix}` }),
  });
  const { taxClass } = (await created.json()) as { taxClass: { id: string } };
  await app.request("http://localhost/api/shop/tax/rates", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      taxClassId: taxClass.id,
      country: "US",
      region: "TX",
      ratePpm: 88_750,
    }),
  });

  try {
    const { variantId } = await published("Taxed chair", 100_000, 3);
    const token = await readyBasket(variantId);
    const { placeOrder } = await import("./orders");
    const { checkoutByToken } = await import("./checkout");
    const checkout = await checkoutByToken(orgId, token);
    if (!checkout) throw new Error("the basket vanished");
    const placed = await placeOrder(checkout);
    if ("error" in placed) throw new Error(placed.error);

    expect(placed.order.taxCents).toBe(8875);
    expect(placed.order.totalCents).toBe(108_875);

    // The line keeps the exact rate it was taxed at, and the nearest whole
    // basis point beside it for anything still reading the old column.
    const [line] = await db
      .select()
      .from(shopOrderLines)
      .where(eq(shopOrderLines.orderId, placed.order.id));
    expect(line?.taxRatePpm).toBe(88_750);
    expect(line?.taxRateBp).toBe(888);

    const paid = await applyPaymentEvent(orgId, {
      reference: placed.order.id,
      status: "paid",
      eventId: `evt_tax_${suffix}`,
    });
    expect(paid.applied).toBe(true);

    // And the entry balances — postJournalEntry throws if it does not, but
    // the sums are checked here so this test fails before a report does.
    const lines = (await db.execute(
      sql`select sum(debit_cents)::int as debits, sum(credit_cents)::int as credits
          from journal_lines jl join journal_entries je on je.id = jl.entry_id
          where je.organization_id = ${orgId} and je.source = ${`shop-order:${placed.order.id}`}`,
    )) as unknown as { debits: number; credits: number }[];
    expect(lines[0]?.debits).toBe(lines[0]?.credits);
    expect(lines[0]?.debits).toBe(108_875);
  } finally {
    // This file's other orders assume an untaxed shop; leave it the way it was.
    await db.execute(
      sql`delete from shop.tax_rates where organization_id = ${orgId}`,
    );
    await db.execute(
      sql`delete from shop.tax_classes where organization_id = ${orgId}`,
    );
  }
});

test("a failed payment cancels the order and puts the stock back", async () => {
  const { variantId } = await published("Failed", 1000, 4);
  const token = await readyBasket(variantId, 2);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "failed",
    eventId: "evt_fail",
  });

  const [after] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(after?.status).toBe("cancelled");

  // Back on the shelf: stock held by a payment that never happened is a shelf
  // that empties itself.
  expect(await free(variantId)).toBe(4);
});

test("a refund reverses the sale, apportioning tax when it is partial", async () => {
  const { variantId } = await published("Refundable", 10_000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: "evt_paid",
  });
  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "refunded",
    eventId: "evt_refund",
    amountCents: 5000,
  });

  const [after] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  /*
   * Still `paid`, and that is the whole point.
   *
   * This asserted `refunded` and it was asserting a bug: the first partial
   * refund flipped the status, and because the branch was guarded on
   * `status !== "refunded"`, every refund after it fell through and did nothing
   * — money handed back at the processor, nothing in the books, no refusal
   * anywhere. A partly refunded order has goods against it, a customer, and a
   * balance somebody may ask about, and calling it refunded takes it out of
   * every report that counts sales while most of its money is still the
   * business's.
   */
  expect(after?.status).toBe("paid");
  expect(after?.refundedCents).toBe(5000);

  const entries = (source: string) =>
    db.execute(
      sql`select sum(debit_cents)::int as debits, sum(credit_cents)::int as credits
          from journal_lines jl join journal_entries je on je.id = jl.entry_id
          where je.organization_id = ${orgId} and je.source like ${source}`,
    ) as unknown as Promise<{ debits: number; credits: number }[]>;

  const half = await entries(`shop-refund:${placed.order.id}%`);
  expect(half[0]?.debits).toBe(5000);
  expect(half[0]?.credits).toBe(5000);

  // And the other half, which used to be swallowed in silence.
  const rest = await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "refunded",
    eventId: "evt_refund_2",
    amountCents: 5000,
  });
  expect(rest.applied).toBe(true);

  const [finished] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(finished?.status).toBe("refunded");
  expect(finished?.refundedCents).toBe(10_000);

  // Both postings, which need different source keys — two equal parts used to
  // share one, and the second was skipped as already posted.
  const whole = await entries(`shop-refund:${placed.order.id}%`);
  expect(whole[0]?.debits).toBe(10_000);
  expect(whole[0]?.credits).toBe(10_000);

  // Nothing left, said rather than silently ignored.
  const over = await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "refunded",
    eventId: "evt_refund_3",
    amountCents: 1,
  });
  expect(over.applied).toBe(false);
  expect(over.reason).toContain("already refunded");
});

test("an order for the wrong amount is refused rather than marked paid", async () => {
  const { variantId } = await published("Checked", 6000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  // A processor that confirms a payment for a different amount is confirming
  // somebody else's payment, or ours at the wrong price.
  const result = await applyPaymentEvent(
    orgId,
    { reference: placed.order.id, status: "paid", eventId: "evt_amount" },
    {
      id: "stripe",
      testConnection: async () => ({ ok: true, message: "" }),
      createCheckout: async () => ({ url: "", reference: "" }),
      verifyWebhook: async () => true,
      parseEvent: () => null,
      confirmPaid: async () => ({ paid: true, amountCents: 100 }),
    },
  );

  expect(result.applied).toBe(false);
  expect(result.reason).toBe("amount mismatch");
  const [after] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(after?.status).toBe("pending");
});

test("fulfilment can be partial, and completes when the last line goes", async () => {
  const { variantId } = await published("Two boxes", 1000, 10);
  const token = await readyBasket(variantId, 4);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);
  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: "evt_boxes",
  });

  const [line] = await db
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, placed.order.id));

  // Lines that are not a list are refused, not read as "send every line".
  for (const lines of ["all", { lineId: line?.id, quantity: 1 }, ["x"]]) {
    const wrong = await app.request(
      `http://localhost/api/shop/orders/${placed.order.id}/fulfillments`,
      { method: "POST", headers, body: JSON.stringify({ lines }) },
    );
    expect(wrong.status, JSON.stringify(lines)).toBe(400);
    expect(((await wrong.json()) as { error: string }).error).toContain(
      "lines",
    );
  }
  expect(await free(variantId)).toBe(6);

  const half = await app.request(
    `http://localhost/api/shop/orders/${placed.order.id}/fulfillments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        lines: [{ lineId: line?.id, quantity: 2 }],
        carrier: "Royal Mail",
        trackingNumber: "RM123",
      }),
    },
  );
  expect(half.status).toBe(201);
  expect((await half.json()) as { complete: boolean }).toMatchObject({
    complete: false,
  });

  // Two are packed and eight are still claimed for this order, so the shelf
  // has not moved yet: a part-shipment must leave the rest held for whoever
  // packs the other two tomorrow.
  expect(await onShelf(variantId)).toBe(10);
  expect(await free(variantId)).toBe(6);

  const rest = await app.request(
    `http://localhost/api/shop/orders/${placed.order.id}/fulfillments`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  expect((await rest.json()) as { complete: boolean }).toMatchObject({
    complete: true,
  });

  const [after] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(after?.fulfillmentStatus).toBe("fulfilled");

  // And now the goods have actually left. This is the only moment the count
  // changes, which is what makes a stocktake mid-morning agree with the shelf.
  expect(await onShelf(variantId)).toBe(6);
  expect(await free(variantId)).toBe(6);

  // Nothing left to send, so asking again is refused rather than recorded.
  const extra = await app.request(
    `http://localhost/api/shop/orders/${placed.order.id}/fulfillments`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  expect(extra.status).toBe(400);
});

test("two presses of Fulfil send the goods once", async () => {
  const { variantId } = await published("One parcel", 1000, 5);
  const token = await readyBasket(variantId, 2);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);
  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: `evt_twice_${crypto.randomUUID()}`,
  });

  const press = () =>
    app.request(
      `http://localhost/api/shop/orders/${placed.order.id}/fulfillments`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
  const answers = await Promise.all([press(), press()]);
  expect(answers.filter((r) => r.status === 201)).toHaveLength(1);

  // Two left the shelf, not four.
  expect(await onShelf(variantId)).toBe(3);
  const [line] = await db
    .select({ fulfilledQty: shopOrderLines.fulfilledQty })
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, placed.order.id));
  expect(line?.fulfilledQty).toBe(2);
});

test("a paid order is refunded rather than cancelled", async () => {
  const { variantId } = await published("Already paid", 2000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);
  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: "evt_cancel",
  });

  const res = await app.request(
    `http://localhost/api/shop/orders/${placed.order.id}/cancel`,
    { method: "POST", headers },
  );
  // Cancelling would leave the money taken and the books saying a sale
  // happened.
  expect(res.status).toBe(409);
});

/*
 * Cancelled once, by whichever press got there first.
 *
 * The check was a read and the write was on the id alone, so anything that
 * moved the order between the two — a payment, or a second press — was
 * cancelled over. Two presses at once are the deterministic way to show it.
 */
test("a cancel only lands on an order that is still pending", async () => {
  const { variantId } = await published("Twice cancelled", 2000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  const cancel = () =>
    app.request(`http://localhost/api/shop/orders/${placed.order.id}/cancel`, {
      method: "POST",
      headers,
    });
  const answers = await Promise.all([cancel(), cancel(), cancel()]);
  expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
});

/*
 * Cancelled and released in one commit.
 *
 * The status was claimed in one statement and the stock released in later
 * ones, so a release that stalled or failed left the order cancelled and its
 * goods still spoken for, with nothing that would ever let them go. Held up
 * here by a lock on the shelf row: while the release waits, the cancellation
 * must not have landed either.
 */
test("a cancel that has not released its stock has not cancelled the order", async () => {
  const { variantId } = await published("Held shelf", 2000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  let letGo = () => {};
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  let locked = () => {};
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const holder = db.transaction(async (tx) => {
    await tx
      .select({ id: shopStock.id })
      .from(shopStock)
      .where(eq(shopStock.variantId, variantId))
      .for("update");
    locked();
    await held;
  });
  await isLocked;

  const pressed = app.request(
    `http://localhost/api/shop/orders/${placed.order.id}/cancel`,
    { method: "POST", headers },
  );
  try {
    await Bun.sleep(300);
    const [mid] = await db
      .select({ status: shopOrders.status })
      .from(shopOrders)
      .where(eq(shopOrders.id, placed.order.id));
    expect(mid?.status).toBe("pending");
  } finally {
    letGo();
    await holder;
  }
  expect((await pressed).status).toBe(200);
  const [after] = await db
    .select({ status: shopOrders.status })
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(after?.status).toBe("cancelled");
  expect(await onShelf(variantId)).toBe(5);
});

/*
 * Refunded and released in one commit.
 *
 * The status went in one statement and the stock came back in later ones, so
 * a release that stalled or failed left the order refunded with its goods
 * still spoken for — and nothing releases a refunded order's stock again.
 * Held up here by a lock on the shelf row, as the cancel test above does it.
 */
test("a whole refund that has not released its stock has not refunded the order", async () => {
  const { variantId } = await published("Held refund", 2000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);
  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: `evt_held_paid_${placed.order.id}`,
  });

  let letGo = () => {};
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  let locked = () => {};
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const holder = db.transaction(async (tx) => {
    await tx
      .select({ id: shopStock.id })
      .from(shopStock)
      .where(eq(shopStock.variantId, variantId))
      .for("update");
    locked();
    await held;
  });
  await isLocked;

  const refunding = applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "refunded",
    eventId: `evt_held_refund_${placed.order.id}`,
  });
  try {
    await Bun.sleep(300);
    const [mid] = await db
      .select({ status: shopOrders.status })
      .from(shopOrders)
      .where(eq(shopOrders.id, placed.order.id));
    expect(mid?.status).toBe("paid");
  } finally {
    letGo();
    await holder;
  }
  await refunding;
  const [after] = await db
    .select({ status: shopOrders.status })
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(after?.status).toBe("refunded");
});

test("a buyer can read their own order with the token and nothing else", async () => {
  const { variantId } = await published("Trackable", 3000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  const res = await app.request(
    `http://localhost/api/shop/storefront/orders/${placed.order.token}`,
    { headers: { origin: STOREFRONT } },
  );
  expect(res.status).toBe(200);
  const { order } = (await res.json()) as {
    order: { number: string; totalCents: number };
  };
  expect(order.number).toBe(placed.order.number);

  // Somebody else's token, or a guess, gets nothing.
  const guessed = await app.request(
    `http://localhost/api/shop/storefront/orders/${crypto.randomUUID()}`,
    { headers: { origin: STOREFRONT } },
  );
  expect(guessed.status).toBe(404);

  /*
   * And the site asking has to be able to read that 404.
   *
   * Without the CORS header the browser blocks the response rather than
   * delivering it, so the shop's own website cannot tell "no such order" from
   * "the shop is down" — and those need different things said to a customer who
   * has just paid. Somebody mistyping one character of an emailed link lands
   * exactly here.
   */
  expect(guessed.headers.get("access-control-allow-origin")).toBe(STOREFRONT);
});

test("a presale run is promised once, not twice", async () => {
  // Two buyers reaching the last of a three-hundred run at the same moment is
  // exactly the case that oversells, so the count is taken by the database in
  // the same conditional write that takes stock.
  const { variantId } = await published("Limited print", 4500, 0);
  await app.request(`http://localhost/api/shop/variants/${variantId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      preorder: true,
      preorderLimit: 2,
      preorderEndsAt: "2027-03-14T00:00:00.000Z",
      preorderNote: "Ships from 14 March",
    }),
  });

  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");

  const place = async (quantity: number) => {
    // The storefront rate limit counts every basket this file has opened.
    const token = await readyBasket(variantId, quantity);
    const checkout = await checkoutByToken(orgId, token);
    if (!checkout) throw new Error("the basket vanished");
    return placeOrder(checkout);
  };

  const first = await place(2);
  expect("error" in first).toBe(false);

  const [afterFirst] = await db
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.id, variantId));
  expect(afterFirst?.preorderSold).toBe(2);
  // Stock is untouched: nothing came off a shelf, because there is no shelf.
  expect(await free(variantId)).toBe(0);

  // The basket refuses the next one outright.
  const refused = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: shopper,
      body: JSON.stringify({ variantId, quantity: 1 }),
    },
  );
  expect(refused.status).toBe(400);

  /**
   * And behind it, the guard that matters when two buyers arrive at once.
   *
   * The basket check happened before either wrote; this is the conditional
   * update that decides who actually got the last of the run.
   */
  const { takeStock } = await import("./catalogue");
  expect(await takeStock(orgId, crypto.randomUUID(), variantId, 1)).toBe(false);

  const [afterSecond] = await db
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.id, variantId));
  expect(afterSecond?.preorderSold).toBe(2);
});

test("two buyers reaching the last of a run: one of them gets it", async () => {
  // The check every basket makes happened before either of these wrote. What
  // decides it is the conditional update, and the only way to see that is to
  // ask twice at once.
  const { variantId } = await published("Final print", 9900, 0);
  await app.request(`http://localhost/api/shop/variants/${variantId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      preorder: true,
      preorderLimit: 1,
      preorderEndsAt: "2027-03-14T00:00:00.000Z",
    }),
  });

  const { takeStock } = await import("./catalogue");
  const [a, b] = await Promise.all([
    takeStock(orgId, crypto.randomUUID(), variantId, 1),
    takeStock(orgId, crypto.randomUUID(), variantId, 1),
  ]);
  expect([a, b].filter(Boolean)).toHaveLength(1);

  const [variant] = await db
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.id, variantId));
  expect(variant?.preorderSold).toBe(1);
});

test("a presale counts every promise made or released at once", async () => {
  // Written as the figure read plus or minus one, sales and releases landing
  // together each overwrote the others, and the count drifted from the
  // promises actually made.
  const { variantId } = await published("Open edition", 2500, 0);
  await app.request(`http://localhost/api/shop/variants/${variantId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      preorder: true,
      preorderEndsAt: "2027-03-14T00:00:00.000Z",
    }),
  });
  const { takeStock, returnStock } = await import("./catalogue");
  const sold = async () =>
    (
      await db
        .select({ n: shopVariants.preorderSold })
        .from(shopVariants)
        .where(eq(shopVariants.id, variantId))
    )[0]?.n;

  const lines = Array.from({ length: 8 }, () => crypto.randomUUID());
  await Promise.all(lines.map((line) => takeStock(orgId, line, variantId, 1)));
  expect(await sold()).toBe(8);

  await Promise.all(
    lines.slice(0, 5).map((line) => returnStock(variantId, line, 1)),
  );
  expect(await sold()).toBe(3);
});

test("erasure removes the person and keeps the sale", async () => {
  // The part everybody gets wrong in one direction or the other: deleting the
  // order loses a sale the business must keep for tax, and keeping it whole
  // ignores the request.
  const { variantId } = await published("Erasable", 3000, 5);
  const token = await readyBasket(variantId, 1);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  const exported = await app.request(
    "http://localhost/api/shop/privacy/export?email=buyer@example.test",
    { headers },
  );
  expect(exported.status).toBe(200);
  const dump = (await exported.json()) as {
    orders: { id: string; lines: unknown[] }[];
  };
  expect(dump.orders.length).toBeGreaterThan(0);
  expect(dump.orders[0]?.lines.length).toBeGreaterThan(0);

  const erased = await app.request("http://localhost/api/shop/privacy/erase", {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "buyer@example.test" }),
  });
  expect(erased.status).toBe(200);

  /*
   * And it says what it did.
   *
   * The screen emptied itself and reported nothing, so an erasure that found
   * twelve orders and one that found none looked identical to the person who
   * has to write back to the customer inside a statutory deadline. The route
   * has always counted; nobody read the count.
   */
  const report = (await erased.json()) as {
    erased: number;
    basketsRemoved: number;
    kept: string;
  };
  expect(report.erased).toBeGreaterThan(0);
  expect(report.kept).toContain("order totals");

  const screen = await Bun.file(
    `${import.meta.dir}/../ui/src/shop-settings.tsx`,
  ).text();
  expect(screen).toContain("erase.data.erased");
  expect(screen).toContain("erase.data.basketsRemoved");

  const [after] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));

  // The person is gone.
  expect(after?.email).toBeNull();
  expect(after?.customerName).toBeNull();
  expect(after?.shippingAddress).toBeNull();
  expect(after?.contactId).toBeNull();

  // The sale is not.
  expect(after?.totalCents).toBe(placed.order.totalCents);
  expect(after?.number).toBe(placed.order.number);
  const lines = await db
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, placed.order.id));
  expect(lines.length).toBeGreaterThan(0);

  // And a second export finds nothing, which is the point.
  const again = await app.request(
    "http://localhost/api/shop/privacy/export?email=buyer@example.test",
    { headers },
  );
  expect(((await again.json()) as { orders: unknown[] }).orders).toHaveLength(
    0,
  );
});

test("baskets nobody came back to are swept", async () => {
  const { variantId } = await published("Abandoned", 1200, 5);
  const token = await readyBasket(variantId, 1);

  const { sweepAbandonedBaskets } = await import("./privacy");
  // Nothing recent goes: somebody may still be typing their address.
  expect((await sweepAbandonedBaskets(72)).removed).toBe(0);

  // Three days later it is an address kept for a sale that never happened.
  const later = new Date(Date.now() + 4 * 24 * 3600_000);
  const swept = await sweepAbandonedBaskets(72, later);
  expect(swept.removed).toBeGreaterThan(0);

  const { checkoutByToken } = await import("./checkout");
  expect(await checkoutByToken(orgId, token)).toBeNull();

  // And the stock is untouched, because a basket never held any.
  expect(await free(variantId)).toBe(5);
});

test("a bill open at the till is not swept as an abandoned basket", async () => {
  const { variantId } = await published("Long tab", 900, 5);
  const token = await readyBasket(variantId, 1);
  await db
    .update(shopCheckouts)
    .set({ inPerson: true })
    .where(eq(shopCheckouts.token, token));

  const { sweepAbandonedBaskets } = await import("./privacy");
  await sweepAbandonedBaskets(72, new Date(Date.now() + 4 * 24 * 3600_000));

  const { checkoutByToken } = await import("./checkout");
  expect(await checkoutByToken(orgId, token)).not.toBeNull();
});

/**
 * A payment must survive the email failing.
 *
 * The buyer's confirmation is a side effect of an order that is already paid
 * for: the money is taken, the sale is posted, the stock is gone. An instance
 * with no mail configured is the normal self-hosted case, and a provider that
 * times out is an ordinary Tuesday. If either turned the webhook into a
 * failure the provider would retry it, and the retry would meet an order it
 * had already applied.
 */
test("a paid order still applies when telling the buyer fails", async () => {
  const { variantId } = await published("Mail fails", 2500, 5);
  const token = await readyBasket(variantId);
  const { placeOrder, applyPaymentEvent: apply } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  // A configured provider that refuses everything, which is what a wrong key
  // or an unreachable host looks like from here.
  const previous = {
    host: process.env.SMTP_HOST,
    from: process.env.EMAIL_FROM,
  };
  process.env.SMTP_HOST = "127.0.0.1";
  process.env.SMTP_PORT = "1";
  process.env.EMAIL_FROM = "shop@example.test";
  try {
    const res = await apply(orgId, {
      reference: placed.order.id,
      status: "paid",
      eventId: `evt_mail_${Date.now()}`,
    });
    expect(res.applied).toBe(true);
  } finally {
    process.env.SMTP_HOST = previous.host;
    process.env.EMAIL_FROM = previous.from;
  }

  const [paid] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(paid?.status).toBe("paid");
  expect(paid?.paidCents).toBe(2500);
});

/**
 * The confirmation is the seller's document: its figures, its footer, its
 * name. A German shop was sent "€25.00". The Sentrello credit stays under
 * it, as it does on every email an instance sends.
 */
test("the order confirmation is written as the seller, not as us", async () => {
  const { variantId } = await published("Seller voice", 2500, 5);
  const token = await readyBasket(variantId);
  const { placeOrder, applyPaymentEvent: apply } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  const env = {
    key: process.env.RESEND_API_KEY,
    smtp: process.env.SMTP_HOST,
    from: process.env.EMAIL_FROM,
  };
  const realFetch = globalThis.fetch;
  const sent: string[] = [];
  Reflect.deleteProperty(process.env, "SMTP_HOST");
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "shop@example.test";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (URL.parse(String(url))?.hostname === "api.resend.com") {
      sent.push(String(JSON.parse(String(init?.body ?? "{}")).html ?? ""));
      return new Response(JSON.stringify({ id: "test" }), { status: 200 });
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;
  await db
    .update(schema.organizations)
    .set({ countryCode: "DE" })
    .where(eq(schema.organizations.id, orgId));
  try {
    await apply(orgId, {
      reference: placed.order.id,
      status: "paid",
      eventId: `evt_voice_${Date.now()}`,
    });
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of [
      ["RESEND_API_KEY", env.key],
      ["SMTP_HOST", env.smtp],
      ["EMAIL_FROM", env.from],
    ] as const) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
    await db
      .update(schema.organizations)
      .set({ countryCode: null })
      .where(eq(schema.organizations.id, orgId));
  }

  const html = sent.at(-1) ?? "";
  expect(html).toContain("25,00");
  expect(html).toContain("Sent by Sentrello");
});

/** Debits and credits per account code, for one order's entry. */
async function entryByCode(
  orderId: string,
): Promise<Record<string, { debits: number; credits: number }>> {
  const rows = (await db.execute(
    sql`select a.code, sum(jl.debit_cents)::int as debits,
               sum(jl.credit_cents)::int as credits
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId}
          and je.source = ${`shop-order:${orderId}`}
        group by a.code`,
  )) as unknown as { code: string; debits: number; credits: number }[];
  return Object.fromEntries(
    rows.map((r) => [r.code, { debits: r.debits, credits: r.credits }]),
  );
}

async function orderPaidWithFee(price: number, event: Record<string, unknown>) {
  const { variantId } = await published(`Fee ${crypto.randomUUID()}`, price, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);
  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: `evt_${crypto.randomUUID()}`,
    ...event,
  } as Parameters<typeof applyPaymentEvent>[1]);
  return placed.order.id;
}

test("the processor's fee is its own expense, and Cash gets what actually landed", async () => {
  // The whole point: a card sale of 100.00 puts 96.80 in the bank. Books that
  // debit Cash 100.00 disagree with the bank statement on every order, and
  // somebody reconciles the difference by hand forever.
  const orderId = await orderPaidWithFee(10_000, { feeCents: 320 });

  const [order] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, orderId));
  expect(order?.feeCents).toBe(320);

  const byCode = await entryByCode(orderId);
  expect(byCode["1000"]?.debits).toBe(9680); // Cash: what arrived
  expect(byCode["6850"]?.debits).toBe(320); // Payment Processing Fees
  expect(byCode["4000"]?.credits).toBe(10_000); // Income: what was earned
});

test("a fee bigger than the order is ignored rather than making Cash negative", async () => {
  // A provider change or a bug, not a fee. Dropped rather than clamped: a
  // wrong number quietly made plausible is worse than no number at all.
  const orderId = await orderPaidWithFee(1000, { feeCents: 5000 });

  const [order] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, orderId));
  expect(order?.feeCents).toBe(0);

  const byCode = await entryByCode(orderId);
  expect(byCode["1000"]?.debits).toBe(1000);
  expect(byCode["6850"]).toBeUndefined();
});

test("an unreported fee posts exactly the entry it always did", async () => {
  // Stripe creates the balance transaction asynchronously, so a prompt webhook
  // finds no fee to read. That must not be a special case in the books.
  const orderId = await orderPaidWithFee(2500, {});

  const byCode = await entryByCode(orderId);
  expect(byCode["1000"]?.debits).toBe(2500);
  expect(byCode["6850"]).toBeUndefined();
});

test("one customer's page is every order that shares their address", async () => {
  // A customer here is not a row — it is the set of orders sharing an email.
  // Somebody who bought twice under two spellings of their name is one person
  // on this page and would be two in a table that stored them.
  const res = await app.request(
    "http://localhost/api/shop/customers/buyer%40example.test",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    customer: { email: string; orders: number };
    orders: { number: string }[];
  };
  expect(body.customer.email).toBe("buyer@example.test");
  expect(body.orders.length).toBe(body.customer.orders);
  expect(body.orders.length).toBeGreaterThan(0);
});

test("somebody who has never bought has no page", async () => {
  const res = await app.request(
    "http://localhost/api/shop/customers/nobody%40example.test",
    { headers },
  );
  // Not an empty page. A customer who does not exist is a 404, or the screen
  // would invent people out of typos.
  expect(res.status).toBe(404);
});

/**
 * The rollback nobody had exercised: an order written, stock taken, and then
 * the processor turns out to be unreachable.
 *
 * The test above covers a shop with no payment account at all, where nothing is
 * written because nothing gets that far. This is the other one, and it is the
 * dangerous one: `placeOrder` runs *first* — deliberately, because an order
 * with no payment is a far better failure than a payment with no order — so by
 * the time the credentials are found to be unreadable, a row exists and stock
 * has been reserved against it.
 *
 * If that rollback is wrong, the shop quietly loses stock it never sold. The
 * customer sees an error and goes away; the business sees three in stock
 * instead of four and has no idea why, and nothing anywhere records that a sale
 * did not happen.
 *
 * Reached by sealing the secret with a key, then corrupting the stored value —
 * which is what an interrupted write, a restored backup from another instance,
 * or a rotated `SENTRELLO_SECRET_KEY` actually leaves behind.
 */
test("a processor that cannot be read takes the order and the stock back with it", async () => {
  await connect("stripe", "test", { enabled: true });
  await db
    .update(schema.paymentAccounts)
    .set({ enabled: true, secretKey: "v1.notactually.sealed.atall" })
    .where(eq(schema.paymentAccounts.organizationId, orgId));

  const { variantId } = await published("Cannot be paid for", 2500, 4);
  expect(await free(variantId)).toBe(4);
  /*
   * Counted before and after rather than asserted to be zero: tests above this
   * one have sold things, and a property written as "the table is empty" is one
   * that only holds while it happens to run first.
   */
  const ordersBefore = (
    await db
      .select()
      .from(shopOrders)
      .where(eq(shopOrders.organizationId, orgId))
  ).length;

  const token = await readyBasket(variantId);
  const res = await app.request(
    `http://localhost/api/shop/storefront/checkout/${token}/pay`,
    { method: "POST", headers: shopper },
  );
  expect(res.status).toBe(503);

  // No half-order left behind for somebody to find and wonder about.
  const orders = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.organizationId, orgId));
  expect(orders).toHaveLength(ordersBefore);

  // And the stock is back on the shelf, which is the half that goes wrong
  // silently: an order can be deleted while its reservation stays behind.
  expect(await free(variantId)).toBe(4);
  expect(await onShelf(variantId)).toBe(4);
});

/**
 * A checkout nobody finished, and the stock it was sitting on.
 *
 * Placing the order claims the goods so that the last one cannot be promised to
 * three people at once. Cancelling a payment releases them and always did — but
 * *not finishing* one, which is much the commonest way a checkout ends, had no
 * path at all. Four abandoned checkouts held every candle a shop had: the
 * inventory screen said four on the shelf, the till said none could be sold, and
 * both were telling the truth about different things.
 */
test("a checkout nobody finished lets go of its stock, eventually", async () => {
  const { variantId } = await published("Abandoned", 1450, 4);
  const token = await readyBasket(variantId, 4);
  const { placeOrder, expireUnpaidOrders } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  // Everything claimed, nothing sellable: correct while somebody is at a
  // payment page.
  expect(await free(variantId)).toBe(0);

  // An hour later nothing is swept. A card redirect takes minutes and a bank
  // debit takes days, and cancelling those is cancelling real sales.
  await expireUnpaidOrders(72, new Date(Date.now() + 3600_000));
  expect(await free(variantId)).toBe(0);

  // Four days later the processor's own checkout session expired long ago, so
  // the order cannot still be paid by the route that created it.
  const swept = await expireUnpaidOrders(
    72,
    new Date(Date.now() + 4 * 24 * 3600_000),
  );
  expect(swept.cancelled).toBeGreaterThanOrEqual(1);
  expect(await free(variantId)).toBe(4);
  // Still on the shelf. Nothing was ever picked up; it was only ever promised.
  expect(await onShelf(variantId)).toBe(4);

  const [after] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(after?.status).toBe("cancelled");
});

/** A sale that was paid for is not tidied away by a nightly job. */
test("a paid order is never swept, however old", async () => {
  const { variantId } = await published("Kept", 1000, 2);
  const token = await readyBasket(variantId);
  const { placeOrder, expireUnpaidOrders } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: `kept-${suffix}`,
    amountCents: placed.order.totalCents,
  });

  await expireUnpaidOrders(72, new Date(Date.now() + 400 * 24 * 3600_000));
  const [after] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(after?.status).toBe("paid");
});

/**
 * One basket makes one order, however many times paying is attempted.
 *
 * A till tender refused for being short leaves the ticket open for a second go;
 * a buyer who does not see the page change presses pay again. Each attempt used
 * to write another order holding its own claim on the stock — so a shop with one
 * candle sold it once and had none left, the second claim held by an order
 * nobody was ever going to pay.
 */
test("paying twice for one basket does not make two orders", async () => {
  const { variantId } = await published("Twice", 1450, 1);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");

  const first = await placeOrder(checkout);
  if ("error" in first) throw new Error(first.error);
  // The second attempt would have been refused for want of stock the first
  // attempt was holding — the shop selling itself out with one order.
  const second = await placeOrder(checkout);
  if ("error" in second) throw new Error(second.error);

  expect(second.order.id).not.toBe(first.order.id);
  expect(await free(variantId)).toBe(0);

  const live = await db
    .select()
    .from(shopOrders)
    .where(
      and(
        eq(shopOrders.checkoutId, checkout.id),
        eq(shopOrders.status, "pending"),
      ),
    );
  expect(live.length).toBe(1);
  expect(live[0]?.id).toBe(second.order.id);
});

/**
 * A shopper is never told the count.
 *
 * A number in stock on a public page tells a competitor what the business turns
 * over. The refusal stays vague for them and carries the figure beside it, for
 * the one caller whose reader works here — the till, where "only two free to
 * sell" is the difference between checking the stock room and apologising to a
 * queue.
 */
test("a shopper is never told the count, and the till is", async () => {
  const { variantId } = await published("Nearly gone", 340, 2);
  const token = await readyBasket(variantId);
  const { checkoutByToken, setLine } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");

  const refused = await setLine(checkout, variantId, 5);
  if (!("error" in refused)) throw new Error("five of two should be refused");
  expect(refused.error).toBe("there are not enough left");
  // Present, and it is the caller's business whether to repeat it to anybody.
  expect(refused.available).toBe(2);
});

/**
 * A number nobody else has, whatever order the rows went in.
 *
 * This numbering used to read the last order **by the date it was placed** and
 * add one, which is right only while orders are created in the same order as
 * the dates on them. They are not: an import, a backfill, an order entered for
 * yesterday, or two sales in one afternoon recorded the other way round all
 * break it — and what the shop does then is refuse the sale with "something
 * went wrong", because the insert violates a unique constraint.
 *
 * A demo with four months of trading behind it hit this on the first real
 * purchase anybody tried to make.
 */
test("an order placed after one dated later still gets a free number", async () => {
  const { variantId } = await published("Numbered", 1000, 20);

  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const place = async () => {
    const token = await readyBasket(variantId);
    const checkout = await checkoutByToken(orgId, token);
    if (!checkout) throw new Error("the basket vanished");
    const placed = await placeOrder(checkout);
    if ("error" in placed) throw new Error(placed.error);
    return placed.order;
  };

  const first = await place();

  /*
   * Dated into the future, which is what a backfill or a corrected date looks
   * like from here: the newest row by date is no longer the highest number.
   */
  await db.execute(
    sql`update shop.orders set placed_at = now() + interval '3 days'
         where id = ${first.id}::uuid`,
  );

  const second = await place();
  expect(second.number).not.toBe(first.number);

  const third = await place();
  expect(third.number).not.toBe(second.number);

  // And every number this shop has handed out is still unique.
  const all = (await db.execute(
    sql`select count(*)::int as n, count(distinct number)::int as d
          from shop.orders where organization_id = ${orgId}`,
  )) as unknown as { n: number; d: number }[];
  expect(all[0]?.d).toBe(all[0]?.n);
});

/** Two at once must not take the same one, which is the other half of it. */
test("two orders placed at the same moment take different numbers", async () => {
  const { variantId } = await published("Concurrent", 500, 40);

  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  // One at a time: the baskets are setup, and four shoppers filling them at
  // once is not what this is about. What must happen together is the placing.
  const baskets: string[] = [];
  for (let i = 0; i < 4; i++) {
    baskets.push(await readyBasket(variantId, 1, `203.0.113.${40 + i}`));
  }

  const placed = await Promise.all(
    baskets.map(async (token) => {
      const checkout = await checkoutByToken(orgId, token);
      if (!checkout) throw new Error("the basket vanished");
      const order = await placeOrder(checkout);
      if ("error" in order) throw new Error(order.error);
      return order.order.number;
    }),
  );

  expect(new Set(placed).size).toBe(placed.length);
});

/**
 * Taking the money without sending anybody to another website.
 *
 * The redirect flow hands a buyer to the processor's page and hopes they come
 * back. This is the other shape — the processor's own card fields inside the
 * shop's page — and the parts that matter here are the ones a shop would only
 * discover after taking money: the order is real and pending, the reference
 * stored is the one the webhook will name, and no URL is handed back, because
 * there is nowhere to go.
 *
 * Stripe is faked at the network, so no key is needed and nothing leaves the
 * machine. What is being checked is this module's half.
 */
test("a payment can be taken in the shop's own page", async () => {
  /*
   * Cleared first. A test above this one deliberately corrupts a stored secret
   * to prove the rollback, and leaves the account behind — so simply adding
   * another leaves two enabled, and the shop takes whichever comes back first.
   * A test that depends on which one that is passes until somebody adds a test
   * above it.
   */
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  await connect("stripe", "test", { enabled: true });
  const { variantId } = await published("Bought in the page", 3400, 5);
  const token = await readyBasket(variantId);

  const realFetch = globalThis.fetch;
  let asked = "";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    asked = String(url);
    if (asked.includes("/payment_intents")) {
      return new Response(
        JSON.stringify({
          id: "pi_in_page",
          client_secret: "pi_in_page_secret_xyz",
          status: "requires_payment_method",
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;

  try {
    const res = await app.request(
      `http://localhost/api/shop/storefront/checkout/${token}/pay`,
      {
        method: "POST",
        headers: { ...shopper, "content-type": "application/json" },
        body: JSON.stringify({ inPage: true }),
      },
    );
    expect(res.status).toBe(201);

    const body = (await res.json()) as {
      clientSecret?: string;
      publicKey?: string;
      url?: string;
      orderNumber?: string;
      returnUrl?: string;
    };

    // What the page needs, and nothing that sends anybody away.
    expect(body.clientSecret).toBe("pi_in_page_secret_xyz");
    expect(body.publicKey).toBe("pk_test_visible");
    expect(body.url).toBeUndefined();
    expect(body.orderNumber).toMatch(/^S-\d+$/);
    expect(body.returnUrl).toContain("/orders/");

    // An intent, not a checkout session.
    expect(asked).toContain("/payment_intents");

    /*
     * And the order exists, unpaid, holding its stock, with the reference the
     * webhook will use. A shop that stored the wrong one confirms nothing: the
     * money moves and the order sits pending for ever.
     */
    const [order] = await db
      .select()
      .from(shopOrders)
      .where(
        and(
          eq(shopOrders.organizationId, orgId),
          eq(shopOrders.number, body.orderNumber ?? ""),
        ),
      );
    expect(order?.status).toBe("pending");
    expect(order?.providerReference).toBe("pi_in_page");
    expect(order?.testMode).toBe(true);
    expect(await free(variantId)).toBe(4);

    /*
     * And the basket is still a basket.
     *
     * A redirect takes somebody away and closing it as they go is right. In the
     * page they have gone nowhere: they can look at the card fields, think
     * better of it and press back to the shop. Closing it there empties their
     * basket under them while a pending order holds the stock, and the only
     * thing left to do is start again.
     */
    const { checkoutByToken: readBasket } = await import("./checkout");
    expect(await readBasket(orgId, token)).not.toBeNull();
  } finally {
    globalThis.fetch = realFetch;
  }
});

/**
 * And a processor with no such flow keeps the redirect rather than failing.
 *
 * PayPal's is a different arrangement entirely. A shop should not lose the
 * ability to take money because it asked for a shape its processor does not
 * have — it should simply be sent the old way.
 */
test("asking for an in-page payment from a provider without one still redirects", async () => {
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  await connect("paypal", "test", { enabled: true });
  const { variantId } = await published("PayPal only", 1200, 3);
  const token = await readyBasket(variantId);

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const at = String(url);
    if (at.includes("/v1/oauth2/token")) {
      return new Response(JSON.stringify({ access_token: "tok" }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (at.includes("/v2/checkout/orders")) {
      return new Response(
        JSON.stringify({
          id: "PAYPAL-1",
          links: [{ rel: "payer-action", href: "https://paypal.test/go" }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;

  try {
    const res = await app.request(
      `http://localhost/api/shop/storefront/checkout/${token}/pay`,
      {
        method: "POST",
        headers: { ...shopper, "content-type": "application/json" },
        body: JSON.stringify({ inPage: true }),
      },
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { url?: string; clientSecret?: string };
    expect(body.url).toBe("https://paypal.test/go");
    expect(body.clientSecret).toBeUndefined();
  } finally {
    globalThis.fetch = realFetch;
    await db
      .delete(schema.paymentAccounts)
      .where(eq(schema.paymentAccounts.organizationId, orgId));
  }
});

/**
 * A payment nobody told us about is found, not thrown away.
 *
 * A webhook can be missed. It can be sent to an endpoint that is not subscribed
 * to that kind of event, arrive while an instance is restarting, or be refused
 * because a signing secret was rotated. In every one of those the customer has
 * paid and the order still says pending — and the nightly sweep would cancel it,
 * put the goods back on the shelf and tell nobody. Money taken, order gone.
 *
 * It happened on a live demo: an in-page payment was made against an endpoint
 * subscribed only to the events the redirect flow sends, and the order sat
 * waiting to be thrown away.
 *
 * So the processor is asked before anything is cancelled, and it is the
 * authority. A payment it confirms is applied late rather than lost — through
 * the same path a webhook uses, so it posts the same journal entry and is
 * checked against the same amount.
 */
test("an order the processor says was paid is never swept away", async () => {
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  await connect("stripe", "test", { enabled: true });

  const { variantId } = await published("Paid but unheard of", 2200, 3);
  // Its own address: the storefront allows five baskets a minute from one, and
  // this file now makes more than that between them.
  const token = await readyBasket(variantId, 1, "203.0.113.71");
  const { placeOrder, expireUnpaidOrders } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  // As if a payment had been started and the webhook never arrived.
  await db
    .update(shopOrders)
    .set({ provider: "stripe", providerReference: "pi_paid_quietly" })
    .where(eq(shopOrders.id, placed.order.id));

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const at = String(url);
    if (at.includes("/payment_intents/pi_paid_quietly")) {
      return new Response(
        JSON.stringify({
          id: "pi_paid_quietly",
          status: "succeeded",
          amount_received: 2200,
          currency: "usd",
          latest_charge: {
            balance_transaction: { fee: 94, currency: "usd" },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;

  try {
    const swept = await expireUnpaidOrders(
      72,
      new Date(Date.now() + 4 * 24 * 3600_000),
    );
    expect(swept.rescued).toBeGreaterThanOrEqual(1);

    const [after] = await db
      .select()
      .from(shopOrders)
      .where(eq(shopOrders.id, placed.order.id));
    // Paid, not cancelled, and the fee the processor reported is in the books.
    expect(after?.status).toBe("paid");
    expect(after?.paidAt).not.toBeNull();
    expect(after?.feeCents).toBe(94);

    // The goods are still claimed for the person who bought them.
    expect(await free(variantId)).toBe(2);

    // And the ledger has it, balanced, from the same posting a webhook uses.
    const lines = await db
      .select()
      .from(schema.journalLines)
      .innerJoin(
        schema.journalEntries,
        eq(schema.journalLines.entryId, schema.journalEntries.id),
      )
      .where(eq(schema.journalEntries.source, `shop-order:${placed.order.id}`));
    expect(lines.length).toBeGreaterThan(0);
    const debits = lines.reduce((n, l) => n + l.journal_lines.debitCents, 0);
    const credits = lines.reduce((n, l) => n + l.journal_lines.creditCents, 0);
    expect(debits).toBe(credits);
  } finally {
    globalThis.fetch = realFetch;
    await db
      .delete(schema.paymentAccounts)
      .where(eq(schema.paymentAccounts.organizationId, orgId));
  }
});

/** And one the processor has never heard of is still swept, as before. */
test("an order no processor confirms is still released", async () => {
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  await connect("stripe", "test", { enabled: true });

  const { variantId } = await published("Never paid", 900, 2);
  const token = await readyBasket(variantId, 1, "203.0.113.72");
  const { placeOrder, expireUnpaidOrders } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  await db
    .update(shopOrders)
    .set({ provider: "stripe", providerReference: "pi_never_paid" })
    .where(eq(shopOrders.id, placed.order.id));

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("/payment_intents/pi_never_paid")) {
      return new Response(
        JSON.stringify({
          id: "pi_never_paid",
          status: "requires_payment_method",
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;

  try {
    await expireUnpaidOrders(72, new Date(Date.now() + 4 * 24 * 3600_000));
    const [after] = await db
      .select()
      .from(shopOrders)
      .where(eq(shopOrders.id, placed.order.id));
    expect(after?.status).toBe("cancelled");
    expect(await free(variantId)).toBe(2);
  } finally {
    globalThis.fetch = realFetch;
    await db
      .delete(schema.paymentAccounts)
      .where(eq(schema.paymentAccounts.organizationId, orgId));
  }
});

/**
 * A double-click is not "first, then second" — it is both at once.
 *
 * The sequential test above proves a second, later attempt replaces the
 * first. This is the harder case: two calls that are truly concurrent, which
 * is what a fast double-click or a double-tap on a phone actually produces.
 * Without a lock held across the decision, both find no previous order and
 * both write one — two pending orders for one basket, each holding its own
 * claim on the stock, and a real risk of the buyer being charged twice.
 */
test("two truly-simultaneous pay attempts on one basket leave only one order live", async () => {
  const { variantId } = await published("Race", 1000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");

  const [a, b] = await Promise.all([
    placeOrder(checkout),
    placeOrder(checkout),
  ]);
  if ("error" in a) throw new Error(a.error);
  if ("error" in b) throw new Error(b.error);

  const live = await db
    .select()
    .from(shopOrders)
    .where(
      and(
        eq(shopOrders.checkoutId, checkout.id),
        eq(shopOrders.status, "pending"),
      ),
    );
  expect(live).toHaveLength(1);
  // Only one order's worth of stock is still claimed, not two.
  expect(await free(variantId)).toBe(4);
});

/**
 * A processor's retry is not always a polite, later, second try.
 *
 * The sequential test above ("a paid event posts a balanced entry, and a
 * repeat does not post twice") proves a *later* duplicate is ignored. This is
 * the harder case: two deliveries of the same event that overlap, which is
 * what a processor's own retry-on-slow-response actually produces. Without a
 * lock held for the whole decision, both read the order as still pending
 * before either has written "paid", and both post a journal entry — income
 * booked twice for one sale.
 */
test("two concurrent paid webhooks for one order post one journal entry", async () => {
  const { variantId } = await published("WebhookRace", 4000, 10);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  const [a, b] = await Promise.all([
    applyPaymentEvent(orgId, {
      reference: placed.order.id,
      status: "paid",
      eventId: "evt_a",
    }),
    applyPaymentEvent(orgId, {
      reference: placed.order.id,
      status: "paid",
      eventId: "evt_b",
    }),
  ]);
  // Exactly one of the two actually applies the payment; the other finds the
  // order already settled.
  expect([a.applied, b.applied].filter(Boolean)).toHaveLength(1);

  const entries = (await db.execute(
    sql`select count(*)::int as n from journal_entries
        where organization_id = ${orgId} and source = ${`shop-order:${placed.order.id}`}`,
  )) as unknown as { n: number }[];
  expect(entries[0]?.n).toBe(1);
});

/**
 * The order confirmation email, an unreachable page otherwise: put in front of
 * the buyer, or it does not exist for them. `linkContact` now runs before the
 * buyer is told, specifically so the account link the confirmation carries
 * is never one step behind.
 */
test("appendAccountLink adds the link only when there is a real one to give", () => {
  const withLink = appendAccountLink(
    "<p>Thanks</p>",
    "https://instance.example.test/account/tok123",
  );
  expect(withLink).toContain("https://instance.example.test/account/tok123");
  expect(withLink).toContain("everything you have with us");

  // No token yet — nothing added, and certainly not an empty href.
  expect(appendAccountLink("<p>Thanks</p>", null)).toBe("<p>Thanks</p>");
  expect(appendAccountLink("<p>Thanks</p>", undefined)).toBe("<p>Thanks</p>");
});

test("the account link goes inside the page, not after it", () => {
  const html = appendAccountLink(
    "<html><body><p>Thanks</p></body></html>",
    "https://instance.example.test/account/tok123",
  );
  expect(html.endsWith("</body></html>")).toBe(true);
  expect(html).toContain("tok123");
});

test("a paid order links its contact before the confirmation would be sent, with a real token", async () => {
  const { variantId } = await published("AccountLink", 3000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: `evt_acct_${Date.now()}`,
  });

  const [paid] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(paid?.contactId).toBeTruthy();

  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, paid?.contactId as string));
  expect(contact?.portalToken).toBeTruthy();

  const real = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const url = await accountUrlFor(orgId, paid?.contactId ?? null);
  process.env.SENTRELLO_BASE_URL = real;

  // Exactly this contact's token, not some other one — the whole point of
  // scoping the lookup by contact and organization together.
  expect(url).toBe(
    `https://instance.example.test/account/${contact?.portalToken}`,
  );
});

test("a guest order with no linked contact gets no account link, not a broken one", async () => {
  const { variantId } = await published("NoLink", 1000, 5);
  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  // An order that was never paid, and so never linked to a contact.
  expect(await accountUrlFor(orgId, null)).toBeNull();
});

/**
 * The sale's entry is built from the order's own stored figures, and those
 * figures only add up to the ledger's identity in the one arrangement the
 * tests happened to cover: net prices, no delivery discount. Two ordinary
 * shops break it.
 *
 * A shop quoting gross — every shop in the UK and the EU — stores a subtotal
 * that is net of tax on the *undiscounted* goods, while the tax it stores is
 * the tax on the discounted ones. A free-delivery code takes its amount off
 * the stored shipping *and* counts it in the stored discount, so the entry
 * subtracts it twice. Either way Σdebits ≠ Σcredits and `postJournalEntry`
 * throws, part-way through the paid handler: the order is already marked
 * paid, so the provider's retry finds nothing to do and the confirmation
 * email, the download links and the books never happen.
 */
async function balanceOf(orderId: string) {
  const rows = (await db.execute(
    sql`select coalesce(sum(debit_cents),0)::int as debits,
               coalesce(sum(credit_cents),0)::int as credits
        from journal_lines jl join journal_entries je on je.id = jl.entry_id
        where je.organization_id = ${orgId} and je.source = ${`shop-order:${orderId}`}`,
  )) as unknown as { debits: number; credits: number }[];
  return rows[0] ?? { debits: 0, credits: 0 };
}

async function payAndPost(variantId: string, code?: string) {
  const token = await readyBasket(variantId);
  if (code) {
    const applied = await app.request(
      `http://localhost/api/shop/storefront/checkout/${token}/code`,
      { method: "POST", headers: shopper, body: JSON.stringify({ code }) },
    );
    if (!applied.ok) {
      throw new Error(
        `code refused: ${applied.status} ${await applied.text()}`,
      );
    }
  }
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);
  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: `evt_bal_${placed.order.id}`,
  });
  return placed.order;
}

test("a discounted order in a shop that quotes gross posts a balanced entry", async () => {
  await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      allowedOrigins: [STOREFRONT],
      currency: "USD",
      pricesIncludeTax: true,
    }),
  });
  const madeClass = await app.request("http://localhost/api/shop/tax/classes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Gross ${suffix}` }),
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
  const product = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Gross-priced thing",
      priceCents: 12_000,
      stockQty: 5,
      taxClassId: taxClass.id,
    }),
  });
  const { product: made, variant } = (await product.json()) as {
    product: { id: string };
    variant: { id: string };
  };
  await app.request(`http://localhost/api/shop/products/${made.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });
  await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code: `gross${suffix}`,
      kind: "percent",
      value: 1000,
    }),
  });

  const order = await payAndPost(variant.id, `GROSS${suffix}`.toUpperCase());

  const { debits, credits } = await balanceOf(order.id);
  expect(debits).toBe(credits);
  // And the sale is in the books at all, rather than the entry having thrown.
  expect(debits).toBeGreaterThan(0);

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

test("a free-delivery code posts a balanced entry", async () => {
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
  await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({ code: `freeship${suffix}`, kind: "shipping" }),
  });

  const { variantId } = await published("Posted thing", 2500, 5);
  const order = await payAndPost(variantId, `FREESHIP${suffix}`.toUpperCase());
  expect(order.shippingCents).toBe(0);
  expect(order.discountCents).toBe(599);

  const { debits, credits } = await balanceOf(order.id);
  expect(debits).toBe(credits);
  expect(debits).toBeGreaterThan(0);
});

/**
 * A refund of goods that never shipped puts them back on the shelf.
 *
 * Stock is a *claim* until it ships: `allocate` raises `allocated` on the row
 * and `shipAllocated` is what writes the count down and drops the claim. So an
 * order paid for and then refunded, with nothing shipped, holds a claim on
 * goods nobody is going to receive.
 *
 * Nothing released it. The abandoned-order sweep takes only orders that are
 * `pending` *and* unpaid, and a refunded one is neither — so the claim was held
 * for ever, the units could not be sold to anybody else, and the shop's own
 * availability was quietly short by every refund it had ever given. A shelf that
 * empties itself, which is the phrase this file already uses about the cancelled
 * case it does handle.
 *
 * Elsewhere in this module a guard refuses to delete a variant that has sold,
 * on the stated grounds that "restocking a refund looks the variant up by id".
 * It was describing something nothing did.
 */
test("a refund of unshipped goods releases the claim on them", async () => {
  const { variantId } = await published("Returnable", 2500, 6);
  expect(await free(variantId)).toBe(6);

  const token = await readyBasket(variantId);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);

  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: `evt_paid_${placed.order.id}`,
  });
  // Claimed, not yet gone: nothing has shipped.
  expect(await free(variantId)).toBe(5);
  expect(await onShelf(variantId)).toBe(6);

  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "refunded",
    eventId: `evt_refund_${placed.order.id}`,
  });

  // Back to six. Before this, it stayed at five for the life of the shop.
  expect(await free(variantId)).toBe(6);
  expect(await onShelf(variantId)).toBe(6);
});

/**
 * A sale in another currency reaches the books in the books' currency.
 *
 * A shop with a region priced in euros sells in euros while its books are kept
 * in its own money, and this posted `totalCents` straight — so euro cents went
 * into a dollar ledger as dollars, and every report built on the ledger was
 * wrong by the exchange rate. The ledger is the source of truth for reports,
 * which makes it the worst place in the product for this.
 *
 * Driven the whole way: a region priced in euros, a rate recorded for euros, a
 * basket opened from a country in that region. The order comes out in euros
 * carrying the rate it was placed at, and the entry has to be in base money and
 * still balance — an entry that does not balance throws, after the order has
 * been marked paid, which loses the sale from the books entirely.
 */
test("a sale in another currency is posted at its own rate, and balances", async () => {
  const { variantId } = await published(`Euro sale ${suffix}`, 2_000, 50);
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "EUR",
    // Half, so a wrong figure is unmistakable rather than a rounding argument.
    rateMicro: 500_000,
    asOf: new Date("2020-01-01T00:00:00Z"),
  });
  await db.insert(shopRegions).values({
    organizationId: orgId,
    name: "The euro zone",
    currency: "EUR",
    countries: ["DE"],
  });

  const opened = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: shopper,
      body: JSON.stringify({ variantId, quantity: 1, country: "DE" }),
    },
  );
  const parsed = (await opened.json()) as { checkout?: { token: string } };
  if (!parsed.checkout) {
    throw new Error(
      `basket refused: ${opened.status} ${JSON.stringify(parsed)}`,
    );
  }
  await app.request(
    `http://localhost/api/shop/storefront/checkout/${parsed.checkout.token}`,
    {
      method: "PATCH",
      headers: shopper,
      body: JSON.stringify({
        email: "euro@example.test",
        shippingAddress: {
          name: "A Buyer",
          country: "DE",
          line1: "1 Hauptstrasse",
        },
      }),
    },
  );

  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, parsed.checkout.token);
  if (!checkout) throw new Error("the basket vanished");
  expect(checkout.currency).toBe("EUR");

  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);
  // The rate is fixed at the sale, the way an invoice carries the rate it was
  // raised at: a rate recorded next March must not restate this.
  expect(placed.order.rateMicro).toBe(500_000);

  await applyPaymentEvent(orgId, {
    reference: placed.order.id,
    status: "paid",
    eventId: `evt_eur_${placed.order.id}`,
  });

  const { debits, credits } = await balanceOf(placed.order.id);
  // Balanced, which is the half that would otherwise throw and lose the sale.
  expect(debits).toBe(credits);
  expect(debits).toBeGreaterThan(0);
  // And in the books' own money: half of what the customer was charged.
  const [row] = await db
    .select({ totalCents: shopOrders.totalCents })
    .from(shopOrders)
    .where(eq(shopOrders.id, placed.order.id));
  expect(debits).toBe(Math.round((row?.totalCents ?? 0) / 2));
});

/**
 * A payment that lands while the nightly sweep is asking about it.
 *
 * The sweep read its stale orders, asked the processor about each, and then
 * cancelled by id alone. A webhook settling the order in between — the
 * processor's answer and its own event racing, which is exactly when a slow
 * bank payment finally arrives — was cancelled over: a paid order marked
 * cancelled and its goods back on the shelf, with the sale in the books.
 */
test("an order paid while the sweep is deciding is not cancelled over", async () => {
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  await connect("stripe", "test", { enabled: true });

  const { variantId } = await published("Paid at the last minute", 1800, 2);
  const token = await readyBasket(variantId, 1, "203.0.113.73");
  const { placeOrder, expireUnpaidOrders } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  const placed = await placeOrder(checkout);
  if ("error" in placed) throw new Error(placed.error);
  await db
    .update(shopOrders)
    .set({ provider: "stripe", providerReference: "pi_paid_meanwhile" })
    .where(eq(shopOrders.id, placed.order.id));

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("/payment_intents/pi_paid_meanwhile")) {
      // The webhook lands while the sweep waits for this answer, and the
      // answer it gets was true a moment ago.
      await applyPaymentEvent(orgId, {
        reference: placed.order.id,
        status: "paid",
        eventId: `meanwhile-${suffix}`,
        amountCents: placed.order.totalCents,
      });
      return new Response(
        JSON.stringify({
          id: "pi_paid_meanwhile",
          status: "requires_payment_method",
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;

  try {
    await expireUnpaidOrders(72, new Date(Date.now() + 4 * 24 * 3600_000));
    const [after] = await db
      .select()
      .from(shopOrders)
      .where(eq(shopOrders.id, placed.order.id));
    expect(after?.status).toBe("paid");
    // Still claimed for the person who paid for it.
    expect(await free(variantId)).toBe(1);
  } finally {
    globalThis.fetch = realFetch;
    await db
      .delete(schema.paymentAccounts)
      .where(eq(schema.paymentAccounts.organizationId, orgId));
  }
});

/**
 * A figure too big for where it is kept.
 *
 * Every cents column here is 32 bits, so $21,474,836.47 is the most one can
 * hold. A price past it, or a basket that adds up past it, reached Postgres as
 * "integer out of range" and the person who typed it was told the shop had
 * broken. Each is refused now, by the name of the figure.
 */
test("a $30M price is refused by name, not with a server error", async () => {
  const res = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Jet", priceCents: 3_000_000_000 }),
  });
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("priceCents");

  const { variantId } = await published("Glider", 10_000);
  const patched = await app.request(
    `http://localhost/api/shop/variants/${variantId}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ priceCents: 3_000_000_000 }),
    },
  );
  expect(patched.status).toBe(400);
  expect(JSON.stringify(await patched.json())).toContain("priceCents");
});

test("a basket that adds up past what an order keeps is refused at Pay by name", async () => {
  // $1M each, 999 of them: every figure fits but the sum.
  const { variantId } = await published("Press", 100_000_000, 999);
  const token = await readyBasket(variantId, 999);
  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");

  const refused = await placeOrder(checkout).then(
    () => null,
    (error: unknown) => error as { status?: number; message?: string },
  );
  expect(refused?.status).toBe(400);
  expect(refused?.message).toContain("subtotal");
  const orders = await db
    .select({ id: shopOrders.id })
    .from(shopOrders)
    .where(eq(shopOrders.checkoutId, checkout.id));
  expect(orders).toHaveLength(0);
});

test("a code's amount, its minimum and a cost past what a column keeps are refused by name", async () => {
  for (const [field, body] of [
    ["value", { kind: "fixed", value: 3_000_000_000 }],
    [
      "minSubtotalCents",
      { kind: "percent", value: 500, minSubtotalCents: 3_000_000_000 },
    ],
  ] as const) {
    const res = await app.request("http://localhost/api/shop/discounts", {
      method: "POST",
      headers,
      body: JSON.stringify({ code: `HUGE${field.length}`, ...body }),
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(JSON.stringify(await res.json())).toContain(field);
  }

  const cost = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Yacht",
      priceCents: 100,
      costCents: 3_000_000_000,
    }),
  });
  expect(cost.status).toBe(400);
  expect(JSON.stringify(await cost.json())).toContain("costCents");
});

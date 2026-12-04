import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  type PaymentProvider,
  registerForTest,
  secrets,
} from "@sentrello/module-sdk";
import { checkoutByToken } from "./checkout";
import shopModule from "./index";
import { freeToSell } from "./inventory";
import { applyPaymentEvent, placeOrder } from "./orders";
import { shopDiscounts, shopDownloads, shopOrders } from "./schema-sales";

/**
 * Ten of the same request at once, on every path where a read decides and a
 * write acts.
 *
 * Ten rather than two: two calls in one process rarely overlap at the gap, and
 * ten is also the size of the connection pool, which is the other way these
 * paths have gone wrong — a lock held on one connection while the holder waits
 * for a second one nobody will hand back.
 */

const N = 10;
const suffix = crypto.randomUUID().slice(0, 8);
const email = `races-${suffix}@example.test`;
const STOREFRONT = `https://races-${suffix}.example.test`;
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
const shopper = { origin: STOREFRONT, "content-type": "application/json" };

let orgId: string;
let headers: Headers;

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
    body: { name: `Races ${suffix}`, slug: `races-${suffix}` },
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
  if (!saved.ok) throw new Error(`settings: ${await saved.text()}`);
});

const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
});

afterAll(async () => {
  await db.execute(
    sql`delete from shop.checkout_lines where checkout_id in
        (select id from shop.checkouts where organization_id = ${orgId})`,
  );
  await db.execute(
    sql`delete from shop.order_lines where order_id in
        (select id from shop.orders where organization_id = ${orgId})`,
  );
  for (const table of [
    "order_events",
    "applied_payment_events",
    "downloads",
    "orders",
    "checkouts",
    "discounts",
    "variants",
    "products",
    "settings",
  ]) {
    await db.execute(
      sql`delete from shop.${sql.raw(table)} where organization_id = ${orgId}`,
    );
  }
  await db.execute(
    sql`delete from journal_lines where entry_id in (select id from journal_entries where organization_id = ${orgId})`,
  );
  for (const table of [
    "journal_entries",
    "accounts",
    "activities",
    "contacts",
  ]) {
    await db.execute(
      sql`delete from ${sql.raw(table)} where organization_id = ${orgId}`,
    );
  }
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

async function published(name: string, priceCents: number, stockQty: number) {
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
  return variant.id;
}

/** A basket ready to pay for. `from` is a distinct shopper's address. */
async function readyBasket(variantId: string, from: string, code?: string) {
  const who = { ...shopper, "x-real-ip": from };
  const opened = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: who,
      body: JSON.stringify({ variantId, quantity: 1 }),
    },
  );
  const parsed = (await opened.json()) as { checkout?: { token: string } };
  if (!parsed.checkout) throw new Error(`basket: ${JSON.stringify(parsed)}`);
  const token = parsed.checkout.token;
  await app.request(`http://localhost/api/shop/storefront/checkout/${token}`, {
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
  });
  if (code) {
    const applied = await app.request(
      `http://localhost/api/shop/storefront/checkout/${token}/code`,
      { method: "POST", headers: who, body: JSON.stringify({ code }) },
    );
    if (!applied.ok) throw new Error(`code: ${await applied.text()}`);
  }
  const checkout = await checkoutByToken(orgId, token);
  if (!checkout) throw new Error("the basket vanished");
  return checkout;
}

async function anOrder(variantId: string, from: string) {
  const placed = await placeOrder(await readyBasket(variantId, from));
  if ("error" in placed) throw new Error(placed.error);
  return placed.order;
}

const entriesFor = async (orderId: string) =>
  (
    (await db.execute(
      sql`select count(*)::int as n from journal_entries
          where organization_id = ${orgId}
            and source like ${`shop-order:${orderId}%`}`,
    )) as unknown as { n: number }[]
  )[0]?.n;

const orderRow = async (id: string) =>
  (await db.select().from(shopOrders).where(eq(shopOrders.id, id)))[0];

test("ten presses of pay on one basket leave one order holding one unit", async () => {
  const variantId = await published("Pressed", 1000, 5);
  const checkout = await readyBasket(variantId, "203.0.113.1");
  const results = await Promise.all(
    Array.from({ length: N }, () => placeOrder(checkout)),
  );
  expect(results.every((r) => !("error" in r))).toBe(true);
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
  expect((await freeToSell(variantId)).available).toBe(4);
}, 60_000);

test("ten buyers for three on the shelf: three orders and no oversell", async () => {
  const variantId = await published("Last three", 1000, 3);
  const baskets = [];
  for (let i = 0; i < N; i++) {
    baskets.push(await readyBasket(variantId, `203.0.113.${20 + i}`));
  }
  const results = await Promise.all(baskets.map((b) => placeOrder(b)));
  expect(results.filter((r) => !("error" in r))).toHaveLength(3);
  const seen = await freeToSell(variantId);
  expect(seen.available).toBe(0);
  expect(seen.onHand).toBe(3);
}, 60_000);

test("one payment event delivered ten times at once posts once", async () => {
  const variantId = await published("Delivered", 2500, 5);
  const order = await anOrder(variantId, "203.0.113.2");
  const results = await Promise.all(
    Array.from({ length: N }, () =>
      applyPaymentEvent(orgId, {
        reference: order.id,
        status: "paid",
        eventId: `evt-same-${order.id}`,
        amountCents: order.totalCents,
      }),
    ),
  );
  expect(results.filter((r) => r.applied)).toHaveLength(1);
  expect(await entriesFor(order.id)).toBe(1);
  expect((await orderRow(order.id))?.status).toBe("paid");
}, 60_000);

test("ten different payment events for one order settle it once", async () => {
  const variantId = await published("Settled", 2500, 5);
  const order = await anOrder(variantId, "203.0.113.3");
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      applyPaymentEvent(orgId, {
        reference: order.id,
        status: "paid",
        eventId: `evt-${i}-${order.id}`,
        amountCents: order.totalCents,
      }),
    ),
  );
  expect(results.filter((r) => r.applied)).toHaveLength(1);
  expect(await entriesFor(order.id)).toBe(1);
}, 60_000);

test("a code capped at one, redeemed by ten at once, is redeemed once", async () => {
  const code = `ONCE${suffix}`.toUpperCase();
  const made = await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code,
      kind: "percent",
      value: 1000,
      maxRedemptions: 1,
    }),
  });
  expect(made.ok).toBe(true);
  const variantId = await published("Capped", 2000, 50);
  const baskets = [];
  for (let i = 0; i < N; i++) {
    baskets.push(await readyBasket(variantId, `203.0.113.${40 + i}`, code));
  }

  const placed = await Promise.all(baskets.map((b) => placeOrder(b)));
  const orders = placed.flatMap((p) => ("error" in p ? [] : [p.order]));
  await Promise.all(
    orders.map((o) =>
      applyPaymentEvent(orgId, {
        reference: o.id,
        status: "paid",
        eventId: `evt-cap-${o.id}`,
        amountCents: o.totalCents,
      }),
    ),
  );

  const [discount] = await db
    .select()
    .from(shopDiscounts)
    .where(
      and(
        eq(shopDiscounts.organizationId, orgId),
        eq(shopDiscounts.code, code),
      ),
    );
  expect(discount?.redemptions).toBe(1);
  // And the money agrees with the counter: one order took the discount.
  expect(orders.filter((o) => o.discountCents > 0)).toHaveLength(1);
}, 60_000);

test("ten presses of refund send one refund to the processor", async () => {
  await db.insert(schema.paymentAccounts).values({
    organizationId: orgId,
    provider: "stripe",
    mode: "test",
    publicKey: "pk_test_visible",
    secretKey: secrets.seal("sk_test_abcdef4242"),
    webhookSecret: secrets.seal("whsec_something"),
    secretHint: "4242",
    enabled: true,
    lastTestOk: true,
    lastTestedAt: new Date(),
  });
  const variantId = await published("Refunded", 3000, 5);
  const order = await anOrder(variantId, "203.0.113.4");
  await db
    .update(shopOrders)
    .set({ provider: "stripe", providerReference: `pi_${suffix}` })
    .where(eq(shopOrders.id, order.id));
  await applyPaymentEvent(orgId, {
    reference: order.id,
    status: "paid",
    eventId: `evt-r-${order.id}`,
    amountCents: order.totalCents,
  });

  let sent = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("/refunds")) {
      sent += 1;
      // Slow enough that every press is in flight before the first answers.
      await Bun.sleep(50);
      return new Response(
        JSON.stringify({ id: `re_${sent}`, amount: order.totalCents }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;

  const responses = await Promise.all(
    Array.from({ length: N }, () =>
      app.request(`http://localhost/api/shop/orders/${order.id}/refund`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      }),
    ),
  );
  expect(responses.filter((r) => r.ok)).toHaveLength(1);
  expect(sent).toBe(1);
  const after = await orderRow(order.id);
  expect(after?.refundedCents).toBe(order.totalCents);
  expect(after?.status).toBe("refunded");
}, 60_000);

test("a link good for one download is good for one download", async () => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/races-${suffix}`;
  await Bun.write(`${dir}/file.txt`, "the goods");
  const before = process.env.SENTRELLO_FILES_DIR;
  process.env.SENTRELLO_FILES_DIR = dir;
  try {
    const variantId = await published("Digital", 900, 5);
    await db.execute(
      sql`update shop.variants set file_key = 'file.txt' where id = ${variantId}`,
    );
    const order = await anOrder(variantId, "203.0.113.5");
    // Paid, as every order holding a download link is: the route asks.
    await db
      .update(shopOrders)
      .set({ status: "paid", paidAt: new Date() })
      .where(eq(shopOrders.id, order.id));
    const token = `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(
      /-/g,
      "",
    );
    await db.insert(shopDownloads).values({
      organizationId: orgId,
      orderId: order.id,
      variantId,
      token,
      expiresAt: new Date(Date.now() + 86_400_000),
      maxDownloads: 1,
    });

    const responses = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        app.request(`http://localhost/api/shop/download/${token}`, {
          headers: { "x-real-ip": `198.51.100.${i + 1}` },
        }),
      ),
    );
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    const [link] = await db
      .select()
      .from(shopDownloads)
      .where(eq(shopDownloads.token, token));
    expect(link?.downloadCount).toBe(1);
  } finally {
    if (before === undefined)
      Reflect.deleteProperty(process.env, "SENTRELLO_FILES_DIR");
    else process.env.SENTRELLO_FILES_DIR = before;
  }
}, 60_000);

/**
 * Two payment pages for one basket, and the first one paid after the second
 * press cancelled its order.
 */
function stubProcessor(refuse = false) {
  const refunds: number[] = [];
  const provider = {
    async refund(_reference: string, amountCents: number) {
      if (refuse) return { ok: false, amountCents: 0, message: "declined" };
      refunds.push(amountCents);
      return { ok: true, amountCents };
    },
  } as unknown as PaymentProvider;
  return { provider, refunds };
}

/** Two presses of pay: the first order cancelled, the second pending. */
async function twoPresses(name: string, from: string, code?: string) {
  const variantId = await published(name, 1500, 5);
  const basket = await readyBasket(variantId, from, code);
  const first = await placeOrder(basket);
  const second = await placeOrder(basket);
  if ("error" in first || "error" in second) throw new Error("not placed");
  expect((await orderRow(first.order.id))?.status).toBe("cancelled");
  return { variantId, first: first.order, second: second.order };
}

const entry = async (source: string) =>
  (await db.execute(
    sql`select e.id,
          coalesce(sum(l.debit_cents), 0)::int as d,
          coalesce(sum(l.credit_cents), 0)::int as c
        from journal_entries e join journal_lines l on l.entry_id = e.id
        where e.organization_id = ${orgId} and e.source = ${source}
        group by e.id`,
  )) as unknown as { id: string; d: number; c: number }[];

test("the first page paid while the second is still unpaid: the paid one wins", async () => {
  const code = `LATE${suffix}`.toUpperCase();
  await app.request("http://localhost/api/shop/discounts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code,
      kind: "percent",
      value: 1000,
      maxRedemptions: 1,
    }),
  });
  const { variantId, first, second } = await twoPresses(
    "Two tabs",
    "203.0.113.60",
    code,
  );
  const { provider, refunds } = stubProcessor();

  const result = await applyPaymentEvent(
    orgId,
    {
      reference: first.id,
      status: "paid",
      eventId: `evt-late-${first.id}`,
      amountCents: first.totalCents,
    },
    provider,
  );
  expect(result.applied).toBe(true);
  expect(refunds).toHaveLength(0);
  expect((await orderRow(first.id))?.status).toBe("paid");
  expect((await orderRow(second.id))?.status).toBe("cancelled");
  // One unit held, by the order that was paid for.
  expect((await freeToSell(variantId)).available).toBe(4);
  expect(await entriesFor(first.id)).toBe(1);
  expect(await entriesFor(second.id)).toBe(0);
  const [discount] = await db
    .select()
    .from(shopDiscounts)
    .where(
      and(
        eq(shopDiscounts.organizationId, orgId),
        eq(shopDiscounts.code, code),
      ),
    );
  expect(discount?.redemptions).toBe(1);
}, 60_000);

test("the first page paid after the second was paid too: the late one goes back", async () => {
  const { first, second } = await twoPresses("Both tabs", "203.0.113.61");
  const { provider, refunds } = stubProcessor();
  await applyPaymentEvent(
    orgId,
    {
      reference: second.id,
      status: "paid",
      eventId: `evt-second-${second.id}`,
      amountCents: second.totalCents,
    },
    provider,
  );

  const late = await applyPaymentEvent(
    orgId,
    {
      reference: first.id,
      status: "paid",
      eventId: `evt-first-${first.id}`,
      amountCents: first.totalCents,
    },
    provider,
  );
  expect(late.applied).toBe(false);
  expect(refunds).toEqual([first.totalCents]);
  const after = await orderRow(first.id);
  expect(after?.status).toBe("cancelled");
  expect(after?.refundedCents).toBe(first.totalCents);
  expect((await orderRow(second.id))?.status).toBe("paid");
  // In and out of the books, each side balanced.
  for (const source of [
    `shop-late:${first.id}`,
    `shop-late-refund:${first.id}`,
  ]) {
    const [posted] = await entry(source);
    expect(posted?.d).toBe(first.totalCents);
    expect(posted?.c).toBe(first.totalCents);
  }
  // And a redelivery does nothing more.
  await applyPaymentEvent(
    orgId,
    {
      reference: first.id,
      status: "paid",
      eventId: `evt-first-${first.id}`,
      amountCents: first.totalCents,
    },
    provider,
  );
  expect(refunds).toHaveLength(1);
}, 60_000);

test("money for an order cancelled by hand is refunded, and a refused refund is tried again", async () => {
  const variantId = await published("Cancelled by hand", 1200, 5);
  const order = await anOrder(variantId, "203.0.113.62");
  await db
    .update(shopOrders)
    .set({ status: "cancelled", cancelledAt: new Date() })
    .where(eq(shopOrders.id, order.id));
  const event = {
    reference: order.id,
    status: "paid" as const,
    eventId: `evt-hand-${order.id}`,
    amountCents: order.totalCents,
  };

  const refused = stubProcessor(true);
  const first = await applyPaymentEvent(orgId, event, refused.provider);
  expect(first.applied).toBe(false);
  // Owed back, and on the books as owed back.
  expect(await entry(`shop-late:${order.id}`)).toHaveLength(1);
  expect(await entry(`shop-late-refund:${order.id}`)).toHaveLength(0);

  const working = stubProcessor();
  await applyPaymentEvent(orgId, event, working.provider);
  expect(working.refunds).toEqual([order.totalCents]);
  expect(await entry(`shop-late:${order.id}`)).toHaveLength(1);
  expect(await entry(`shop-late-refund:${order.id}`)).toHaveLength(1);
  expect((await orderRow(order.id))?.refundedCents).toBe(order.totalCents);
}, 60_000);

import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";
import { applyPaymentEvent } from "./orders";
import { shopAppliedPaymentEvents, shopOrders } from "./schema-sales";

/**
 * The same payment event, acted on exactly once.
 *
 * This used to rest on the order's own status: a paid order refuses a second
 * payment, a refunded one refuses a second refund. Exact while an order is
 * refunded wholly and once — and the reason partial refunds could not be built.
 * A partly refunded order is still `paid`, so the status stops being a guard
 * and a redelivered refund pays somebody twice.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const STOREFRONT = `https://idem-${suffix}.example.test`;
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);

let orgId: string;
let userId: string;
let headers: Headers;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );

  const signUp = await signUpAsOwner({
    email: `idem-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Shop Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Idem ${suffix}`, slug: `idem-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  // The storefront has to be an origin this shop answers to, or the basket is
  // refused before any of this gets interesting.
  const saved = await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ allowedOrigins: [STOREFRONT], currency: "USD" }),
  });
  if (!saved.ok)
    throw new Error(`settings did not save: ${await saved.text()}`);
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

/**
 * One published thing, bought, so there is an order to send events about.
 *
 * Placed through `placeOrder` directly rather than through the storefront,
 * which is how the webhook suite next door does it: a basket needs an origin,
 * an address and a shopper's headers, and none of that is what these tests are
 * about.
 */
async function anOrder(): Promise<string> {
  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(
    await post("/api/shop/products", {
      name: "Bun",
      priceCents: 250,
      stockQty: 5,
    }),
  );
  await app.request(`http://localhost/api/shop/products/${made.product.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });

  const opened = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: {
        origin: STOREFRONT,
        "content-type": "application/json",
        "x-real-ip": "203.0.113.10",
      },
      body: JSON.stringify({ variantId: made.variant.id, quantity: 1 }),
    },
  );
  const { checkout } = (await opened.json()) as {
    checkout?: { token: string };
  };
  if (!checkout) throw new Error(`basket refused: ${await opened.text()}`);

  await app.request(
    `http://localhost/api/shop/storefront/checkout/${checkout.token}`,
    {
      method: "PATCH",
      headers: {
        origin: STOREFRONT,
        "content-type": "application/json",
        "x-real-ip": "203.0.113.10",
      },
      body: JSON.stringify({
        email: `buyer-${suffix}@example.test`,
        shippingAddress: {
          name: "A Buyer",
          country: "US",
          region: "TX",
          line1: "1 Main St",
        },
      }),
    },
  );

  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const basket = await checkoutByToken(orgId, checkout.token);
  if (!basket) throw new Error("the basket vanished");
  const placed = await placeOrder(basket);
  if ("error" in placed) throw new Error(placed.error);
  return placed.order.id;
}

const claims = (eventId: string) =>
  db
    .select()
    .from(shopAppliedPaymentEvents)
    .where(
      and(
        eq(shopAppliedPaymentEvents.organizationId, orgId),
        eq(shopAppliedPaymentEvents.eventId, eventId),
      ),
    );

test("an event is written down only once it has been acted on", async () => {
  const orderId = await anOrder();
  const eventId = `evt-paid-${suffix}`;

  const first = await applyPaymentEvent(orgId, {
    reference: orderId,
    status: "paid",
    eventId,
    amountCents: 250,
  });
  expect(first.applied).toBe(true);
  expect(await claims(eventId)).toHaveLength(1);

  const again = await applyPaymentEvent(orgId, {
    reference: orderId,
    status: "paid",
    eventId,
    amountCents: 250,
  });
  expect(again.applied).toBe(false);
  expect(again.reason).toBe("already applied");
  expect(await claims(eventId)).toHaveLength(1);
});

test("a refund replayed against an order that is still paid is refused", async () => {
  // The case the order's own status cannot catch, and the reason partial
  // refunds were blocked: a partly refunded order is still `paid`, so there is
  // nothing in its state to say the refund already happened.
  const orderId = await anOrder();
  await applyPaymentEvent(orgId, {
    reference: orderId,
    status: "paid",
    eventId: `evt-paid-2-${suffix}`,
    amountCents: 250,
  });

  const refundId = `evt-refund-${suffix}`;
  const refunded = await applyPaymentEvent(orgId, {
    reference: orderId,
    status: "refunded",
    eventId: refundId,
    amountCents: 100,
  });
  expect(refunded.applied).toBe(true);

  const replay = await applyPaymentEvent(orgId, {
    reference: orderId,
    status: "refunded",
    eventId: refundId,
    amountCents: 100,
  });
  expect(replay.applied).toBe(false);
  expect(replay.reason).toBe("already applied");
});

test("two different events on one order are both acted on", async () => {
  // The other half of the ratchet: claiming by event must not collapse a sale
  // and its later refund into one thing.
  const orderId = await anOrder();
  const paid = await applyPaymentEvent(orgId, {
    reference: orderId,
    status: "paid",
    eventId: `evt-a-${suffix}`,
    amountCents: 250,
  });
  const refunded = await applyPaymentEvent(orgId, {
    reference: orderId,
    status: "refunded",
    eventId: `evt-b-${suffix}`,
    amountCents: 250,
  });
  expect(paid.applied).toBe(true);
  expect(refunded.applied).toBe(true);

  const [order] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, orderId));
  expect(order?.status).toBe("refunded");
});

/**
 * A settlement that cannot reach the books leaves the order alone.
 *
 * The books used to be posted *before* the order was marked paid and outside
 * the transaction that marked it, so that a posting which threw left the order
 * pending for the provider's retry to pick up. The claim, the posting, the
 * discount count and the download links are one commit now, which makes that
 * property stronger rather than weaker: a throw anywhere takes the status back
 * with it, and there is no longer a window with an order paid and nothing in
 * the ledger — or an entry with no order to match it.
 *
 * Forced here by closing the books through today, which is what
 * `postJournalEntry` refuses. It is also the realistic cause: a business closes
 * a month and a card payment lands a minute later.
 *
 * The same change conditions the claim on the order still being pending, so two
 * payment events for one order arriving together cannot both post. That half is
 * not asserted here, and deliberately: `Promise.all` over this function does not
 * reliably interleave at the gap, so a test written for it passes whether the
 * condition is there or not. The free-core equivalents — issuing a draft,
 * converting a quote — were reproduced against a running instance, and this is
 * the same shape in the same codebase.
 */
test("a sale that cannot be posted leaves the order pending", async () => {
  const orderId = await anOrder();

  await db
    .insert(schema.ledgerSettings)
    .values({ organizationId: orgId, closedThrough: new Date() })
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: new Date() },
    });

  await expect(
    applyPaymentEvent(orgId, {
      reference: orderId,
      status: "paid",
      eventId: `evt-closed-${suffix}`,
      amountCents: 250,
    }),
  ).rejects.toThrow();

  const [order] = await db
    .select({ status: shopOrders.status, paidAt: shopOrders.paidAt })
    .from(shopOrders)
    .where(eq(shopOrders.id, orderId));
  // Pending, so the provider's retry does the whole job once the period is
  // open again. Paid with no entry behind it is the state this must never
  // leave.
  expect(order?.status).toBe("pending");
  expect(order?.paidAt).toBeNull();

  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `shop-order:${orderId}`),
      ),
    );
  expect(entries).toHaveLength(0);

  await db
    .delete(schema.ledgerSettings)
    .where(eq(schema.ledgerSettings.organizationId, orgId));
});

/**
 * An order refunded in three parts gives back all of its tax, and no more.
 *
 * Each part's tax was rounded on its own: 7 cents of tax on 2.50, refunded as
 * 0.83, 0.83 and 0.84, took back 2, 2 and 2, and a cent stayed in Tax Payable
 * for a sale that had been handed back in full.
 */
test("an order refunded in thirds takes back exactly the tax it charged", async () => {
  const orderId = await anOrder();
  await db
    .update(shopOrders)
    .set({ totalCents: 250, taxCents: 7, shippingCents: 0, discountCents: 0 })
    .where(eq(shopOrders.id, orderId));
  await applyPaymentEvent(orgId, {
    reference: orderId,
    status: "paid",
    eventId: `evt-thirds-paid-${suffix}`,
    amountCents: 250,
  });
  for (const [i, cents] of [83, 83, 84].entries()) {
    const done = await applyPaymentEvent(orgId, {
      reference: orderId,
      status: "refunded",
      eventId: `evt-thirds-${i}-${suffix}`,
      amountCents: cents,
    });
    expect(done.applied).toBe(true);
  }

  const lines = await db
    .select({
      code: schema.accounts.code,
      net: sql<number>`sum(${schema.journalLines.creditCents} - ${schema.journalLines.debitCents})::int`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .innerJoin(
      schema.accounts,
      eq(schema.accounts.id, schema.journalLines.accountId),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        sql`(${schema.journalEntries.source} = ${`shop-order:${orderId}`} or ${schema.journalEntries.source} like ${`shop-refund:${orderId}:%`})`,
      ),
    )
    .groupBy(schema.accounts.code);
  // The sale is wholly undone: every account it touched is back to nothing.
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) expect(line).toEqual({ code: line.code, net: 0 });
});

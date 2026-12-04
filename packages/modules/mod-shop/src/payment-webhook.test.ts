import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import type { ModuleContext } from "@sentrello/module-sdk";
import {
  clearPaymentWebhooks,
  registerForTest,
  secrets,
} from "@sentrello/module-sdk";
import shopModule from "./index";
import { shopSettings } from "./schema";
import { shopOrderLines, shopOrders } from "./schema-sales";

/**
 * The shop, behind the one door a payment processor knocks on.
 *
 * Connecting a processor used to register exactly one address with it — this
 * module's. An invoice paid by card therefore arrived here, at a handler that
 * did not recognise it, answered 200 and dropped it: the money moved, the
 * invoice stayed open, and the customer was chased for a bill they had already
 * settled.
 *
 * So the address belongs to the platform now, and the shop *declares* that it
 * listens rather than owning a URL. Which means this suite is the acceptance
 * test for that change on this side: until the declaration below works, a card
 * payment for an order reaches nobody at all.
 *
 * The endpoint is Core's and is imported from the sibling clone, because the
 * question worth asking is not whether the shop's consumer returns true. It is
 * whether a signed event from Stripe, through the real endpoint, settles a real
 * order — and whether the three things that went wrong before cannot happen
 * again: a redelivery applying twice, an event belonging to somebody else being
 * swallowed here, and a failure disappearing into a 200.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `payhook-shop-${suffix}@example.test`;
const STOREFRONT = `https://payhook-${suffix}.example.test`;
const SECRET = `whsec_${suffix}`;

process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

// Only the shop's consumer, whatever an earlier file left registered. The
// test harness keeps consumers for the life of the process, unlike the
// loader, which starts empty; until it does, a suite about the shop's
// handling of an event must not be answered by invoicing's too.
clearPaymentWebhooks();
const app = registerForTest(shopModule);

let orgId: string;
let headers: Headers;

const core = join(import.meta.dir, "../../../..");

/** Signs exactly as Stripe does, so the test proves the check, not itself. */
async function signed(raw: string): Promise<Headers> {
  const timestamp = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${raw}`),
  );
  const hex = [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return new Headers({
    "content-type": "application/json",
    "stripe-signature": `t=${timestamp},v1=${hex}`,
  });
}

async function deliver(raw: string, forged = false) {
  const signature = forged
    ? new Headers({
        "content-type": "application/json",
        "stripe-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`,
      })
    : await signed(raw);
  return app.request("http://localhost/api/payments/webhook/stripe", {
    method: "POST",
    headers: signature,
    body: raw,
  });
}

/** The row the platform writes before it dispatches anything. */
async function recorded(eventId: string) {
  const [row] = await db
    .select()
    .from(schema.paymentWebhookEvents)
    .where(eq(schema.paymentWebhookEvents.eventId, eventId));
  return row;
}

/** How many journal entries this order has, which is the double-count guard. */
async function entriesFor(orderId: string): Promise<number> {
  const rows = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `shop-order:${orderId}`));
  return rows.length;
}

/** Debits and credits of everything posted for an order. */
async function balanceOf(orderId: string) {
  const lines = await db
    .select()
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.source, `shop-order:${orderId}`));
  return {
    lines: lines.length,
    debits: lines.reduce((n, l) => n + l.journal_lines.debitCents, 0),
    credits: lines.reduce((n, l) => n + l.journal_lines.creditCents, 0),
  };
}

/** A paid order, ready to be told about by a processor. */
async function pendingOrder(
  name: string,
  priceCents: number,
  reference: string,
  from: string,
): Promise<{ id: string; totalCents: number }> {
  const created = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, priceCents, stockQty: 5 }),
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

  const shopper = {
    origin: STOREFRONT,
    "content-type": "application/json",
    "x-real-ip": from,
  };
  const opened = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: shopper,
      body: JSON.stringify({ variantId: variant.id, quantity: 1 }),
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
      headers: shopper,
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

  const { placeOrder } = await import("./orders");
  const { checkoutByToken } = await import("./checkout");
  const basket = await checkoutByToken(orgId, checkout.token);
  if (!basket) throw new Error("the basket vanished");
  const placed = await placeOrder(basket);
  if ("error" in placed) throw new Error(placed.error);

  // As if the buyer had started a payment in the shop's own page.
  orderFor[reference] = placed.order.id;
  await db
    .update(shopOrders)
    .set({ provider: "stripe", providerReference: reference })
    .where(eq(shopOrders.id, placed.order.id));

  return { id: placed.order.id, totalCents: placed.order.totalCents };
}

/** A Stripe in-page payment for one of our orders, as Stripe sends it. */
const paidEvent = (eventId: string, orderId: string, amountCents: number) =>
  JSON.stringify({
    id: eventId,
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: `pi_${eventId}`,
        amount_received: amountCents,
        metadata: { order_id: orderId },
      },
    },
  });

/**
 * Stripe confirming the money, which the shop insists on before it believes a
 * webhook. `throwOn` is how a consumer is made to fail on purpose.
 */
let throwOn: string | null = null;
/** Which order each intent was opened for, as Stripe holds it in metadata. */
const orderFor: Record<string, string> = {};
/** What Stripe says has been refunded on each intent, and in what currency. */
const refundedSoFar: Record<string, number> = {};
const currencyOf: Record<string, string> = {};
/** An intent whose confirmation leaves out what it was worth. */
let noAmountFor: string | null = null;
const realFetch = globalThis.fetch;
function stubStripe(paid: Record<string, number>) {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const at = String(url);
    for (const [reference, amount] of Object.entries(paid)) {
      if (at.includes(`/payment_intents/${reference}`)) {
        if (throwOn === reference) throw new Error("Stripe is unreachable");
        return new Response(
          JSON.stringify({
            id: reference,
            status: "succeeded",
            ...(noAmountFor === reference ? {} : { amount_received: amount }),
            currency: currencyOf[reference] ?? "usd",
            metadata: { order_id: orderFor[reference] },
            latest_charge: {
              balance_transaction: { fee: 0, currency: "usd" },
              amount_refunded: refundedSoFar[reference] ?? 0,
              currency: currencyOf[reference] ?? "usd",
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );

  /*
   * Core's endpoint, mounted on the same app the shop registered itself into.
   *
   * By path rather than by package: Core is AGPL and this repository is not,
   * so its sources are symlinked at `node_modules/@sentrello/*` and the
   * modules-free bundles are not among them. The sibling clone is required to
   * run any test here at all — `scripts/link-core.sh` refuses without it — so
   * a missing endpoint is a broken checkout, not a reason to skip the one
   * suite that proves card payments still arrive.
   */
  const endpoint = (await import(
    join(core, "packages/modules-free/settings/src/payment-webhook.ts")
  )) as {
    registerPaymentWebhookEndpoint: (ctx: ModuleContext) => void;
  };
  endpoint.registerPaymentWebhookEndpoint({ app } as unknown as ModuleContext);

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Payhook shop ${suffix}`, slug: `payhook-shop-${suffix}` },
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
  if (!saved.ok)
    throw new Error(`settings did not save: ${await saved.text()}`);

  await db.insert(schema.paymentAccounts).values({
    organizationId: orgId,
    provider: "stripe",
    mode: "test",
    publicKey: "pk_test_visible",
    secretKey: secrets.seal("sk_test_abcdef4242"),
    webhookSecret: secrets.seal(SECRET),
    enabled: true,
    lastTestOk: true,
    lastTestedAt: new Date(),
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await db.execute(
    sql`delete from shop.checkout_lines where checkout_id in
        (select id from shop.checkouts where organization_id = ${orgId})`,
  );
  for (const table of [
    "order_events",
    "fulfillments",
    "downloads",
    "checkouts",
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
  await db
    .delete(schema.paymentWebhookEvents)
    .where(eq(schema.paymentWebhookEvents.organizationId, orgId));
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));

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
 * The whole point, and the thing that stops working the moment Core ships
 * without this: a card payment for an order, at the platform's address.
 */
test("a shop order paid by card is settled through the platform's endpoint", async () => {
  const order = await pendingOrder(
    "Paid by card",
    2200,
    "pi_settled",
    "203.0.113.90",
  );
  stubStripe({ pi_settled: order.totalCents });

  const eventId = `evt_settled_${suffix}`;
  const answer = await deliver(paidEvent(eventId, order.id, order.totalCents));
  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject({ ok: true, claimedBy: "shop" });

  const [settled] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, order.id));
  expect(settled?.status).toBe("paid");
  expect(settled?.paidCents).toBe(order.totalCents);

  // Double entry, balanced, once.
  expect(await entriesFor(order.id)).toBe(1);
  const books = await balanceOf(order.id);
  expect(books.lines).toBeGreaterThan(0);
  expect(books.debits).toBe(books.credits);

  // And the platform wrote down who took it, so the connections screen has
  // nothing to report.
  expect((await recorded(eventId))?.claimedBy).toBe("shop");
});

/**
 * Every processor retries. Belt and braces: the platform loses the insert on a
 * redelivery, and the shop's own status guard would refuse it anyway — neither
 * is allowed to be the only one.
 */
test("the same event delivered again is applied once", async () => {
  const order = await pendingOrder(
    "Paid twice over",
    1750,
    "pi_twice",
    "203.0.113.91",
  );
  stubStripe({ pi_twice: order.totalCents });

  const eventId = `evt_twice_${suffix}`;
  const raw = paidEvent(eventId, order.id, order.totalCents);

  expect((await deliver(raw)).status).toBe(200);
  const [first] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, order.id));

  const again = await deliver(raw);
  expect(again.status).toBe(200);
  expect(await again.json()).toMatchObject({ duplicate: true });

  const [second] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, order.id));
  expect(second?.paidAt?.getTime()).toBe(first?.paidAt?.getTime() ?? -1);
  expect(await entriesFor(order.id)).toBe(1);

  // And the shop's own guard on its own, without the platform in front of it:
  // the event offered straight to the consumer changes nothing either.
  const { paymentWebhookConsumers } = await import("@sentrello/module-sdk");
  const shop = paymentWebhookConsumers("stripe").find(
    (c) => c.moduleId === "shop",
  );
  if (!shop) throw new Error("the shop registered no payment consumer");
  await shop.handle({
    provider: "stripe",
    organizationId: orgId,
    eventId: `${eventId}_bypass`,
    eventType: "payment_intent.succeeded",
    raw,
    headers: new Headers(),
  });
  expect(await entriesFor(order.id)).toBe(1);
});

/**
 * The original bug, in reverse.
 *
 * An invoice paid by card is not the shop's event, and a shop that claims it
 * is the same silence the other way round — the invoicing side would never
 * hear about it and the platform would record the event as handled. So the
 * shop claims what it can find an order for, and nothing else.
 */
test("an invoice paid by card is not claimed by the shop", async () => {
  const eventId = `evt_invoice_${suffix}`;
  const raw = JSON.stringify({
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${eventId}`,
        payment_status: "paid",
        amount_total: 12_500,
        metadata: { invoice_id: crypto.randomUUID() },
      },
    },
  });

  const answer = await deliver(raw);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject({ claimedBy: null });

  // Written down with no claimant, which is what the connections screen reads.
  const row = await recorded(eventId);
  expect(row).toBeDefined();
  expect(row?.claimedBy).toBeNull();
});

/**
 * Loud, not lossy.
 *
 * A consumer that throws has to hand the record back, or the processor's retry
 * is deduplicated against a delivery that did nothing at all — a payment taken
 * and never recorded, which is the failure this whole endpoint exists to end.
 */
test("a shop consumer that throws releases the event so a retry works", async () => {
  const order = await pendingOrder(
    "Paid while Stripe was down",
    3400,
    "pi_flaky",
    "203.0.113.92",
  );
  stubStripe({ pi_flaky: order.totalCents });

  const eventId = `evt_flaky_${suffix}`;
  const raw = paidEvent(eventId, order.id, order.totalCents);

  throwOn = "pi_flaky";
  const failed = await deliver(raw);
  expect(failed.status).toBe(500);
  // Taken back, so the retry below is a first delivery rather than a duplicate.
  expect(await recorded(eventId)).toBeUndefined();
  const [unpaid] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, order.id));
  expect(unpaid?.status).toBe("pending");

  throwOn = null;
  const retried = await deliver(raw);
  expect(retried.status).toBe(200);
  expect(await retried.json()).toMatchObject({ claimedBy: "shop" });

  const [paid] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, order.id));
  expect(paid?.status).toBe("paid");
  expect(await entriesFor(order.id)).toBe(1);
});

/** A body nobody signed is nobody's word that money moved. */
test("a forged signature settles nothing", async () => {
  const order = await pendingOrder(
    "Never really paid",
    900,
    "pi_forged",
    "203.0.113.93",
  );
  stubStripe({ pi_forged: order.totalCents });

  const eventId = `evt_forged_${suffix}`;
  const answer = await deliver(
    paidEvent(eventId, order.id, order.totalCents),
    true,
  );
  expect(answer.status).toBe(401);

  expect(await recorded(eventId)).toBeUndefined();
  const [untouched] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, order.id));
  expect(untouched?.status).toBe("pending");
  expect(await entriesFor(order.id)).toBe(0);
});

/** Stripe announcing a refund, as it does: the charge's total refunded so far. */
const refundedEvent = (
  eventId: string,
  orderId: string,
  intent: string,
  refundedSoFar: number,
) =>
  JSON.stringify({
    id: eventId,
    type: "charge.refunded",
    data: {
      object: {
        id: `ch_${eventId}`,
        payment_intent: intent,
        amount_refunded: refundedSoFar,
        metadata: { order_id: orderId },
      },
    },
  });

/**
 * A refund is announced as a running total, and was read as one refund.
 *
 * `charge.refunded` carries `amount_refunded`, the whole of what has gone back
 * on the charge so far. So a refund pressed in the shop — applied on the way
 * out, then announced by the processor — was booked twice, and a second
 * partial refund made at the processor booked the first one again with it.
 */
test("a refund announced by the processor is booked once, whoever sent it", async () => {
  const order = await pendingOrder(
    "Partly given back",
    10_000,
    "pi_refunds",
    "203.0.113.94",
  );
  stubStripe({ pi_refunds: order.totalCents });
  expect(
    (
      await deliver(
        paidEvent(`evt_refunds_paid_${suffix}`, order.id, order.totalCents),
      )
    ).status,
  ).toBe(200);

  // From the shop's own refund button, which applies it on the way out.
  const { applyPaymentEvent } = await import("./orders");
  const sent = await applyPaymentEvent(orgId, {
    reference: "pi_refunds",
    status: "refunded",
    eventId: `manual:${crypto.randomUUID()}`,
    amountCents: 3_000,
  });
  expect(sent.applied).toBe(true);

  const refunded = async () => {
    const [row] = await db
      .select()
      .from(shopOrders)
      .where(eq(shopOrders.id, order.id));
    return row?.refundedCents;
  };

  // Then the processor says so: 3,000 refunded on the charge, in total.
  refundedSoFar.pi_refunds = 3_000;
  expect(
    (
      await deliver(
        refundedEvent(`evt_refund_a_${suffix}`, order.id, "pi_refunds", 3_000),
      )
    ).status,
  ).toBe(200);
  expect(await refunded()).toBe(3_000);

  // A second refund of 2,000 made at the processor: 5,000 in total.
  refundedSoFar.pi_refunds = 5_000;
  await deliver(
    refundedEvent(`evt_refund_b_${suffix}`, order.id, "pi_refunds", 5_000),
  );
  expect(await refunded()).toBe(5_000);

  // An older announcement arriving late changes nothing.
  await deliver(
    refundedEvent(`evt_refund_c_${suffix}`, order.id, "pi_refunds", 3_000),
  );
  expect(await refunded()).toBe(5_000);

  // And the books gave back exactly half of the sale, not more.
  const lines = await db
    .select()
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(
      sql`${schema.journalEntries.source} like ${`shop-refund:${order.id}%`}`,
    );
  const debits = lines.reduce((n, l) => n + l.journal_lines.debitCents, 0);
  const credits = lines.reduce((n, l) => n + l.journal_lines.creditCents, 0);
  expect(debits).toBe(credits);
  expect(debits).toBe(5_000);
});

/** An order paid by card through the endpoint, with Stripe stubbed for it. */
async function paidOrder(name: string, reference: string, from: string) {
  const order = await pendingOrder(name, 8_000, reference, from);
  stubStripe({ [reference]: order.totalCents });
  const answer = await deliver(
    paidEvent(`evt_${reference}_paid_${suffix}`, order.id, order.totalCents),
  );
  expect(answer.status).toBe(200);
  return order;
}

async function refundedCentsOf(orderId: string) {
  const [row] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, orderId));
  return row?.refundedCents;
}

/**
 * The message's figure is not the processor's.
 *
 * `amount_refunded` on the event body was what the books gave back. Stripe is
 * asked now, about this order's own payment, and only its total moves money.
 */
test("a refund announcement claiming more than the processor refunded moves only the processor's figure", async () => {
  const order = await paidOrder("Asked about", "pi_overclaim", "203.0.113.95");
  refundedSoFar.pi_overclaim = 2_000;

  const answer = await deliver(
    refundedEvent(
      `evt_overclaim_${suffix}`,
      order.id,
      "pi_overclaim",
      order.totalCents,
    ),
  );
  expect(answer.status).toBe(200);
  expect(await refundedCentsOf(order.id)).toBe(2_000);
});

/** A payment in another currency is not this order's money to give back. */
test("a refund on a payment in another currency moves nothing", async () => {
  const order = await paidOrder("Wrong money", "pi_euros", "203.0.113.96");
  currencyOf.pi_euros = "eur";
  refundedSoFar.pi_euros = 1_000;

  await deliver(
    refundedEvent(`evt_euros_${suffix}`, order.id, "pi_euros", 1_000),
  );
  expect(await refundedCentsOf(order.id)).toBe(0);
});

/**
 * The order the message named, and the order the payment was opened for.
 *
 * A body naming our order against a payment Stripe holds for something else
 * takes nothing out of our books.
 */
test("a refund whose payment the processor holds for another order moves nothing", async () => {
  const order = await paidOrder(
    "Somebody else's",
    "pi_elsewhere",
    "203.0.113.97",
  );
  orderFor.pi_elsewhere = crypto.randomUUID();
  refundedSoFar.pi_elsewhere = 4_000;

  await deliver(
    refundedEvent(`evt_elsewhere_${suffix}`, order.id, "pi_elsewhere", 4_000),
  );
  expect(await refundedCentsOf(order.id)).toBe(0);
});

/** A confirmation that says nothing about the amount confirms nothing. */
test("a payment the processor confirms without an amount settles nothing", async () => {
  const order = await pendingOrder(
    "No figure",
    4_100,
    "pi_nofigure",
    "203.0.113.98",
  );
  stubStripe({ pi_nofigure: order.totalCents });
  noAmountFor = "pi_nofigure";
  try {
    await deliver(
      paidEvent(`evt_nofigure_${suffix}`, order.id, order.totalCents),
    );
  } finally {
    noAmountFor = null;
  }
  const [row] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, order.id));
  expect(row?.status).toBe("pending");
  expect(await entriesFor(order.id)).toBe(0);
});

/**
 * A refund made at the processor, for an order paid on the processor's page.
 *
 * The charge names its payment intent and the order stores its checkout
 * session, so this refund found no order and was dropped as somebody else's.
 */
test("a processor refund of a hosted checkout order finds its order through the session", async () => {
  const order = await pendingOrder(
    "Paid on their page",
    6_000,
    "cs_hosted",
    "203.0.113.99",
  );
  const session = (refunded: number) => ({
    id: "cs_hosted",
    payment_status: "paid",
    amount_total: order.totalCents,
    currency: "usd",
    metadata: { order_id: order.id },
    payment_intent: {
      id: "pi_hosted",
      currency: "usd",
      latest_charge: {
        amount_refunded: refunded,
        currency: "usd",
        balance_transaction: { fee: 0, currency: "usd" },
      },
    },
  });
  let refunded = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const at = String(url);
    if (at.includes("/checkout/sessions?") && at.includes("pi_hosted")) {
      return Response.json({ data: [{ id: "cs_hosted" }] });
    }
    if (at.includes("/checkout/sessions/cs_hosted")) {
      return Response.json(session(refunded));
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;

  const paid = JSON.stringify({
    id: `evt_hosted_paid_${suffix}`,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_hosted",
        client_reference_id: order.id,
        payment_status: "paid",
        amount_total: order.totalCents,
      },
    },
  });
  expect((await deliver(paid)).status).toBe(200);

  refunded = 1_500;
  const answer = await deliver(
    JSON.stringify({
      id: `evt_hosted_refund_${suffix}`,
      type: "charge.refunded",
      data: {
        object: {
          id: "ch_hosted",
          payment_intent: "pi_hosted",
          amount_refunded: 1_500,
          metadata: {},
        },
      },
    }),
  );
  expect(await answer.json()).toMatchObject({ claimedBy: "shop" });
  expect(await refundedCentsOf(order.id)).toBe(1_500);
});

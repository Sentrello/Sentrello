import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { activePaymentAccount } from "@sentrello/db/payments";
import {
  createModuleApp,
  registerForTest,
  secrets,
} from "@sentrello/module-sdk";
import proCore from "./index";
import { recordCardPayment } from "./invoicing";
import { stripeKeysFor } from "./keys";

const suffix = crypto.randomUUID().slice(0, 8);
const email = `portalpay-${suffix}@example.test`;
const app = registerForTest(proCore);

let orgId: string;
let headers: Headers;
let mine: string;
let theirs: string;
let myToken: string;
let myInvoiceId: string;
let theirInvoiceId: string;

/** An invoice for a contact, with no payments against it. */
async function invoiceFor(contactId: string, totalCents: number) {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `INV-${crypto.randomUUID().slice(0, 6)}`,
      status: "open",
      currency: "USD",
      subtotalCents: totalCents,
      taxCents: 0,
      totalCents,
    })
    .returning();
  if (!invoice) throw new Error("could not create invoice");
  return invoice.id;
}

beforeAll(async () => {
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Portal pay ${suffix}`, slug: `portal-pay-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [a] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Marguerite",
      email: `m-${suffix}@example.test`,
      portalToken: "a".repeat(43),
    })
    .returning();
  const [b] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Somebody Else",
      email: `s-${suffix}@example.test`,
      portalToken: "b".repeat(43),
    })
    .returning();
  mine = a?.id ?? "";
  theirs = b?.id ?? "";
  myToken = "a".repeat(43);

  myInvoiceId = await invoiceFor(mine, 20000);
  theirInvoiceId = await invoiceFor(theirs, 99900);
});

afterAll(async () => {
  const invoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  const ids = invoices.map((i) => i.id);
  if (ids.length) {
    await db
      .delete(schema.invoiceLines)
      .where(inArray(schema.invoiceLines.invoiceId, ids));
    await db
      .delete(schema.payments)
      .where(inArray(schema.payments.invoiceId, ids));
  }
  for (const [table, column] of [
    [schema.invoices, schema.invoices.organizationId],
    [schema.contacts, schema.contacts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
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

const pay = (token: string, invoiceId: string) =>
  app.request(`http://localhost/portal/${token}/pay/${invoiceId}`, {
    method: "POST",
  });

test("a card payment is refused unless Stripe confirms it", async () => {
  // Without a key nothing can be confirmed, so nothing may be recorded — the
  // failure mode has to be an unpaid invoice, never a free one.
  const previous = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = "";
  try {
    const result = await recordCardPayment(
      {
        invoiceId: myInvoiceId,
        amountCents: 20000,
        reference: "cs_test_unconfirmable",
      },
      orgId,
    );
    expect(result.recorded).toBe(false);
    expect(result.reason).toBe("unconfirmed");

    const payments = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceId, myInvoiceId));
    expect(payments).toHaveLength(0);
  } finally {
    process.env.STRIPE_SECRET_KEY = previous ?? "";
  }
});

test("an event for an unknown invoice records nothing", async () => {
  const result = await recordCardPayment(
    {
      invoiceId: crypto.randomUUID(),
      amountCents: 1000,
      reference: "cs_test_unknown",
    },
    orgId,
  );
  expect(result.recorded).toBe(false);
  expect(result.reason).toBe("unknown invoice");
});

test("the same session is never recorded twice", async () => {
  // Stripe retries until it gets a 2xx, so the same session will arrive again.
  // A second payment row would over-credit the invoice and the ledger.
  const reference = `cs_test_dupe_${suffix}`;
  await db.insert(schema.payments).values({
    organizationId: orgId,
    invoiceId: myInvoiceId,
    amountCents: 20000,
    method: "stripe",
    gatewayRef: reference,
  });

  const result = await recordCardPayment(
    { invoiceId: myInvoiceId, amountCents: 20000, reference },
    orgId,
  );
  expect(result.recorded).toBe(false);
  expect(result.reason).toBe("already recorded");

  const payments = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.gatewayRef, reference));
  expect(payments).toHaveLength(1);

  await db
    .delete(schema.payments)
    .where(eq(schema.payments.gatewayRef, reference));
});

test("a valid token cannot pay somebody else's invoice", async () => {
  // The invoice id is in the form, so editing it is the obvious attack: a real
  // customer aiming their own link at another customer's bill.
  const res = await pay(myToken, theirInvoiceId);
  expect(res.status).toBe(404);
});

/**
 * Only a bill the portal shows is a bill the portal takes money for.
 *
 * The page lists invoices that were sent and are not in the bin; this route
 * asked only that the document be the customer's and have something owing.
 * A credit note is stored as a positive figure with status "open", so its id
 * in this form opened a checkout for the money the business owes the
 * customer — and an invoice filed away in the bin could still be paid.
 */
test("a credit note or a binned invoice cannot be paid from the portal", async () => {
  const [note] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: mine,
      number: `CN-${crypto.randomUUID().slice(0, 6)}`,
      kind: "credit_note",
      referenceInvoiceId: myInvoiceId,
      status: "open",
      currency: "USD",
      subtotalCents: 4000,
      taxCents: 0,
      totalCents: 4000,
    })
    .returning();
  const binned = await invoiceFor(mine, 7000);
  await db
    .update(schema.invoices)
    .set({ deletedAt: new Date() })
    .where(eq(schema.invoices.id, binned));

  expect((await pay(myToken, note?.id ?? "")).status).toBe(404);
  expect((await pay(myToken, binned)).status).toBe(404);
});

test("a wrong or short token gets nowhere", async () => {
  expect((await pay("z".repeat(43), myInvoiceId)).status).toBe(404);
  expect((await pay("short", myInvoiceId)).status).toBe(404);
});

test("an unknown invoice is a 404, not a checkout", async () => {
  expect((await pay(myToken, crypto.randomUUID())).status).toBe(404);
});

test("a settled invoice sends the customer back rather than charging again", async () => {
  const settled = await invoiceFor(mine, 5000);
  await db.insert(schema.payments).values({
    organizationId: orgId,
    invoiceId: settled,
    amountCents: 5000,
    method: "bank",
  });

  const res = await pay(myToken, settled);
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe(`/portal/${myToken}`);
});

test("none of the payment routes exist without entitlement", async () => {
  // The loader never registers this bundle on a Free instance; this pins the
  // second layer, per request: a licence that lapses while the process runs
  // takes the routes with it, customer-facing ones included. Checked with
  // `entitled` forced false — an entitled-then-lapsed instance, since a
  // never-entitled boot never runs `register()` at all.
  const lapsed = registerForTest(proCore, createModuleApp(), () => false);

  // Real records throughout, so each entitled answer is provably not 404 —
  // the tests around this one answer the portal and webhook routes, and the
  // check below answers for checkout. A fictional id would be refused by a
  // route's own lookup, and a gate that had gone would look exactly like one
  // that refused.
  expect(
    (
      await app.request(
        `http://localhost/api/invoices/${myInvoiceId}/checkout`,
        {
          method: "POST",
          headers,
        },
      )
    ).status,
  ).not.toBe(404);

  for (const [path, init] of [
    [`/portal/${myToken}/pay/${myInvoiceId}`, { method: "POST" }],
    [`/api/invoices/${myInvoiceId}/checkout`, { method: "POST", headers }],
  ] as const) {
    const res = await lapsed.request(`http://localhost${path}`, init);
    expect(res.status).toBe(404);
  }

  // Credit notes are not in either list: this module no longer has the
  // route. `/api/invoices/:id/credit` in the free invoicing module is the
  // one implementation, on every tier.
  expect(
    (
      await app.request(
        `http://localhost/api/invoices/${myInvoiceId}/credit-notes`,
        { method: "POST", headers, body: JSON.stringify({}) },
      )
    ).status,
  ).toBe(404);
});

test("with no payment provider configured, paying returns to the page", async () => {
  // A missing Stripe key must not be a stack trace in a customer's face.
  const previous = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = "";
  try {
    const res = await pay(myToken, myInvoiceId);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/portal/${myToken}`);
  } finally {
    if (previous === undefined) process.env.STRIPE_SECRET_KEY = "";
    else process.env.STRIPE_SECRET_KEY = previous;
  }
});

/**
 * The sandbox, then live — the flip nobody had ever watched happen.
 *
 * The whole promise of connecting a processor from a screen is this order:
 * paste the keys, test them, take a payment in the sandbox until it looks
 * right, then turn on live. Nobody edits a file on a server. The switch itself
 * is one row being enabled and the others not, and until now no test had ever
 * followed a real payment across it — so "flip to live" was a button whose
 * effect on the money was assumed.
 *
 * What has to hold, and is the only thing that matters: **the key the customer's
 * card is actually charged with is the one belonging to the mode that is turned
 * on.** Getting that wrong in either direction is the worst bug this feature
 * has — a rehearsal that takes real money, or a real sale that takes none.
 */
const ACCOUNTS = { test: "sk_test_sandboxkey01", live: "sk_live_realkey01" };

/** The connection rows a business ends up with: one per mode, one enabled. */
async function connect(mode: "test" | "live") {
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  for (const which of ["test", "live"] as const) {
    await db.insert(schema.paymentAccounts).values({
      organizationId: orgId,
      provider: "stripe",
      mode: which,
      secretKey: secrets.seal(ACCOUNTS[which]),
      secretHint: secrets.hint(ACCOUNTS[which]),
      webhookSecret: secrets.seal(`whsec_${which}`),
      // Exactly one row is on, which is what stops a sandbox payment taking
      // real money.
      enabled: which === mode,
    });
  }
}

test("the mode that is turned on decides which key the card is charged with", async () => {
  const charged: string[] = [];
  const stripe = Bun.serve({
    port: 0,
    fetch: (req) => {
      charged.push(req.headers.get("authorization") ?? "");
      return Response.json({
        id: `cs_test_${charged.length}`,
        url: "https://checkout.stripe.test/session",
      });
    },
  });
  const previousBase = process.env.STRIPE_API_BASE;
  const previousKey = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_API_BASE = `http://localhost:${stripe.port}/v1`;
  /*
   * Cleared for the length of this test. The environment fallback is there so
   * an instance that was taking payments yesterday keeps taking them today,
   * and it would answer here too — hiding the very thing being asserted.
   */
  process.env.STRIPE_SECRET_KEY = "";

  try {
    await connect("test");
    const sandbox = await pay(myToken, myInvoiceId);
    expect(sandbox.status).toBe(303);
    expect(sandbox.headers.get("location")).toBe(
      "https://checkout.stripe.test/session",
    );
    expect(charged.at(-1)).toBe(`Bearer ${ACCOUNTS.test}`);

    // The flip. One row off, another on — no file edited, no restart.
    await connect("live");
    const real = await pay(myToken, myInvoiceId);
    expect(real.status).toBe(303);
    expect(charged.at(-1)).toBe(`Bearer ${ACCOUNTS.live}`);

    // And back, because a business that flips to live early has to be able to
    // step back into the sandbox without losing its live keys.
    await connect("test");
    await pay(myToken, myInvoiceId);
    expect(charged.at(-1)).toBe(`Bearer ${ACCOUNTS.test}`);
  } finally {
    stripe.stop(true);
    process.env.STRIPE_API_BASE = previousBase;
    process.env.STRIPE_SECRET_KEY = previousKey;
    await db
      .delete(schema.paymentAccounts)
      .where(eq(schema.paymentAccounts.organizationId, orgId));
  }
});

/**
 * The way back from the card page names this instance, never the address the
 * request arrived on.
 *
 * The Host header is the caller's to choose. Built from it, the checkout's
 * success and cancel addresses ended on whatever site the caller named, so a
 * customer who had just paid was sent somewhere that was not the business.
 */
test("the way back from paying is the configured address, whatever Host was sent", async () => {
  const bodies: string[] = [];
  const stripe = Bun.serve({
    port: 0,
    fetch: async (req) => {
      bodies.push(await req.text());
      return Response.json({
        id: `cs_test_${bodies.length}`,
        url: "https://checkout.stripe.test/session",
      });
    },
  });
  const previous = {
    api: process.env.STRIPE_API_BASE,
    key: process.env.STRIPE_SECRET_KEY,
    base: process.env.SENTRELLO_BASE_URL,
  };
  process.env.STRIPE_API_BASE = `http://localhost:${stripe.port}/v1`;
  process.env.STRIPE_SECRET_KEY = "";
  const fromElsewhere = () =>
    app.request(`http://evil.example/portal/${myToken}/pay/${myInvoiceId}`, {
      method: "POST",
      headers: { host: "evil.example" },
    });
  const backTo = () =>
    new URLSearchParams(bodies.at(-1) ?? "").get("success_url") ?? "";

  try {
    await connect("test");

    process.env.SENTRELLO_BASE_URL = "https://books.example";
    expect((await fromElsewhere()).status).toBe(303);
    expect(backTo()).toBe(`https://books.example/portal/${myToken}?paid=1`);

    // Unset is not a reason to trust the caller either.
    Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    expect((await fromElsewhere()).status).toBe(303);
    expect(backTo()).not.toContain("evil.example");
    expect(backTo()).toStartWith("http://localhost:3000/portal/");
  } finally {
    stripe.stop(true);
    process.env.STRIPE_API_BASE = previous.api;
    process.env.STRIPE_SECRET_KEY = previous.key;
    if (previous.base === undefined) {
      Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    } else process.env.SENTRELLO_BASE_URL = previous.base;
    await db
      .delete(schema.paymentAccounts)
      .where(eq(schema.paymentAccounts.organizationId, orgId));
  }
});

/**
 * The signing secret follows the flip too.
 *
 * A webhook arrives with no session and no organization, so the enabled
 * connection is what decides whose secret it is checked against. If that
 * lagged behind the mode, a live payment would be signed with the sandbox's
 * secret, fail verification, and the invoice would stay open with the money
 * taken — the failure that looks like nothing happening.
 *
 * Read the way the platform's payment endpoint reads it — the enabled row,
 * unsealed — rather than through a helper of this module's own, because that
 * endpoint is what actually checks the signature now.
 */
test("the webhook is verified against the mode that is turned on", async () => {
  try {
    await connect("test");
    const sandbox = await activePaymentAccount(orgId, "stripe");
    expect(secrets.open(sandbox?.webhookSecret ?? "")).toBe("whsec_test");
    expect((await stripeKeysFor(orgId)).secretKey).toBe(ACCOUNTS.test);

    await connect("live");
    const live = await activePaymentAccount(orgId, "stripe");
    expect(secrets.open(live?.webhookSecret ?? "")).toBe("whsec_live");
    expect((await stripeKeysFor(orgId)).secretKey).toBe(ACCOUNTS.live);
  } finally {
    await db
      .delete(schema.paymentAccounts)
      .where(eq(schema.paymentAccounts.organizationId, orgId));
  }
});

/**
 * What the card is charged for, against what the page says is owed.
 *
 * The shared document page works the balance out from the payments, the credit
 * notes raised against the invoice and any discount already given up, and
 * prints "Still due" from it. Both routes that create a checkout session used
 * the total and the payments only — so a customer looking at a bill the
 * business had half credited pressed Pay and was charged the whole of it, and
 * a voided invoice still had a working Pay button. `invoiceState` is the one
 * computation behind the badge and the balance everywhere else; this is that
 * computation, on the amount that actually reaches somebody's card.
 */
async function standInStripe() {
  const amounts: number[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const form = new URLSearchParams(await req.text());
      amounts.push(
        Number(form.get("line_items[0][price_data][unit_amount]") ?? 0),
      );
      return Response.json({
        id: `cs_test_${amounts.length}`,
        url: "https://checkout.stripe.test/session",
      });
    },
  });
  const previousBase = process.env.STRIPE_API_BASE;
  const previousKey = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_API_BASE = `http://localhost:${server.port}/v1`;
  process.env.STRIPE_SECRET_KEY = "";
  await connect("live");
  return {
    amounts,
    async stop() {
      server.stop(true);
      process.env.STRIPE_API_BASE = previousBase;
      process.env.STRIPE_SECRET_KEY = previousKey;
      await db
        .delete(schema.paymentAccounts)
        .where(eq(schema.paymentAccounts.organizationId, orgId));
    },
  };
}

test("a credit note comes off what the card is charged", async () => {
  const invoiceId = await invoiceFor(mine, 10000);
  await db.insert(schema.invoices).values({
    organizationId: orgId,
    contactId: mine,
    kind: "credit_note",
    referenceInvoiceId: invoiceId,
    number: `CN-${crypto.randomUUID().slice(0, 6)}`,
    status: "open",
    currency: "USD",
    subtotalCents: 6000,
    taxCents: 0,
    totalCents: 6000,
  });

  const stripe = await standInStripe();
  try {
    expect((await pay(myToken, invoiceId)).status).toBe(303);
    // £40, which is what the page the button sits on says is still due.
    expect(stripe.amounts.at(-1)).toBe(4000);

    // And the same from the staff side, which raises the same session.
    const staff = await app.request(
      `http://localhost/api/invoices/${invoiceId}/checkout`,
      { method: "POST", headers },
    );
    expect(staff.status).toBe(200);
    expect(stripe.amounts.at(-1)).toBe(4000);
  } finally {
    await stripe.stop();
  }
});

test("a discount already given up comes off it too", async () => {
  const invoiceId = await invoiceFor(mine, 10000);
  await db
    .update(schema.invoices)
    .set({ earlyDiscountTakenCents: 500 })
    .where(eq(schema.invoices.id, invoiceId));

  const stripe = await standInStripe();
  try {
    expect((await pay(myToken, invoiceId)).status).toBe(303);
    expect(stripe.amounts.at(-1)).toBe(9500);
  } finally {
    await stripe.stop();
  }
});

test("a voided invoice has no Pay button behind it", async () => {
  // The customer still holds the link they were sent. Taking money for a bill
  // the business has withdrawn is worse than any amount being wrong.
  const invoiceId = await invoiceFor(mine, 7500);
  await db
    .update(schema.invoices)
    .set({ status: "void" })
    .where(eq(schema.invoices.id, invoiceId));

  const stripe = await standInStripe();
  try {
    const res = await pay(myToken, invoiceId);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/portal/${myToken}`);
    expect(stripe.amounts).toHaveLength(0);

    const staff = await app.request(
      `http://localhost/api/invoices/${invoiceId}/checkout`,
      { method: "POST", headers },
    );
    expect(staff.status).toBe(400);
    expect(stripe.amounts).toHaveLength(0);
  } finally {
    await stripe.stop();
  }
});

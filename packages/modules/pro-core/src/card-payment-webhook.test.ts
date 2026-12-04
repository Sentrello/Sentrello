import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { creditBalanceFor } from "@sentrello/db/customer-credit";
import { CORE_ACCOUNTS } from "@sentrello/db/ledger";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import {
  clearPaymentWebhooks,
  registerForTest,
  secrets,
} from "@sentrello/module-sdk";
import settings from "@sentrello/module-settings";
import proCore from "./index";
import { lockedPayments } from "./invoicing";

/**
 * The failure this whole change exists to end, followed all the way through.
 *
 * A customer paid an invoice by card. The processor had been handed exactly
 * one address when it was connected — the shop's — so the event reached a
 * handler that did not recognise it, answered 200, and dropped it. The money
 * moved, the invoice stayed open, and the customer was chased for a bill they
 * had already settled.
 *
 * Core owns the door now and this module declares that it listens. So the
 * test is the real one: a real signed Stripe event posted at the platform's
 * real endpoint, against a real connection, with Stripe standing in for
 * itself on a local socket. Nothing here stubs the seam the bug lived in.
 *
 * Registered beside Core's settings module rather than beneath a fake,
 * because a stub of the platform would only ever have agreed with itself —
 * which is what four months of a silent 200 already proved.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `cardhook-${suffix}@example.test`;
const SECRET = `whsec_${suffix}`;
const KEY = "sk_live_cardhook";
const stripeBaseBefore = process.env.STRIPE_API_BASE;
const app = registerForTest(proCore);
registerForTest(settings, app);

let orgId: string;
let headers: Headers;
let contactId: string;

/** Stripe, answering for itself: every session it is asked about was paid. */
let stripe: ReturnType<typeof Bun.serve>;
let asked: string[] = [];
/** Set to make Stripe fail the way an outage does, rather than say "not paid". */
let stripeBroken = false;
/** What Stripe reports the session was worth, when it should differ. */
let reportedAmount: number | null = null;
/** What Stripe says it kept, on the balance transaction. Null: not reported yet. */
let reportedFee: number | null = null;
/** The session Stripe says paid a given intent, for the refund lookup. */
let sessionForPaymentIntent: string | null = null;
/** The currency Stripe reports for a session or intent. Null: dollars. */
let reportedCurrency: string | null = null;
/**
 * What Stripe holds for each session and intent: the invoice our checkout
 * wrote into its metadata, and for an intent what has been refunded on it.
 * Filled by the helpers that build the events, so an honest event and Stripe
 * agree, and overwritten by the tests where they must not.
 */
const sessionInvoice = new Map<string, string>();
const intents = new Map<
  string,
  { refundedCents: number; invoiceId?: string }
>();

async function signed(raw: string): Promise<Record<string, string>> {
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
  return {
    "content-type": "application/json",
    "stripe-signature": `t=${timestamp},v1=${hex}`,
  };
}

/** A paid checkout session, as Stripe sends it. */
const invoicePaid = (
  eventId: string,
  invoiceId: string,
  amountCents: number,
) => {
  sessionInvoice.set(`cs_${eventId}`, invoiceId);
  return JSON.stringify({
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${eventId}`,
        payment_status: "paid",
        amount_total: amountCents,
        metadata: { invoice_id: invoiceId },
      },
    },
  });
};

/** The same event the Shop takes: a paid session for an order, not an invoice. */
const orderPaid = (eventId: string, amountCents: number) =>
  JSON.stringify({
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${eventId}`,
        payment_status: "paid",
        amount_total: amountCents,
        metadata: { order_id: crypto.randomUUID() },
      },
    },
  });

/** Posts an event at the platform's one door, as Stripe would. */
async function deliver(raw: string, headerOverride?: Record<string, string>) {
  return app.request("http://localhost/api/payments/webhook/stripe", {
    method: "POST",
    headers: headerOverride ?? (await signed(raw)),
    body: raw,
  });
}

async function invoiceFor(
  totalCents: number,
  over: {
    currency?: string;
    rateMicro?: number;
    contactId?: string | null;
  } = {},
) {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: over.contactId === null ? null : (over.contactId ?? contactId),
      number: `INV-${crypto.randomUUID().slice(0, 6)}`,
      status: "open",
      currency: over.currency ?? "USD",
      ...(over.rateMicro === undefined ? {} : { rateMicro: over.rateMicro }),
      subtotalCents: totalCents,
      taxCents: 0,
      totalCents,
    })
    .returning();
  if (!invoice) throw new Error("could not create invoice");
  return invoice;
}

/** Σdebits === Σcredits for every entry this organization has, individually. */
async function ledgerBalances(): Promise<boolean> {
  const rows = await db
    .select({
      entryId: schema.journalLines.entryId,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));
  const perEntry = new Map<string, number>();
  for (const row of rows) {
    perEntry.set(
      row.entryId,
      (perEntry.get(row.entryId) ?? 0) + row.debitCents - row.creditCents,
    );
  }
  return [...perEntry.values()].every((net) => net === 0);
}

/** The lines this payment posted, by account code. */
async function postingsFor(
  paymentId: string,
  prefix = "payment",
): Promise<Record<string, number>> {
  const rows = await db
    .select({
      code: schema.accounts.code,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .innerJoin(
      schema.accounts,
      eq(schema.accounts.id, schema.journalLines.accountId),
    )
    .where(eq(schema.journalEntries.source, `${prefix}:${paymentId}`));
  const by: Record<string, number> = {};
  for (const row of rows) {
    by[row.code] = (by[row.code] ?? 0) + row.debitCents - row.creditCents;
  }
  return by;
}

async function paymentsOn(invoiceId: string) {
  return db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoiceId));
}

async function statusOf(invoiceId: string) {
  const [row] = await db
    .select({ status: schema.invoices.status })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoiceId));
  return row?.status;
}

async function setPolicy(policy: "refuse" | "credit") {
  await db
    .insert(schema.invoicingSettings)
    .values({ organizationId: orgId, overpaymentPolicy: policy })
    .onConflictDoUpdate({
      target: schema.invoicingSettings.organizationId,
      set: { overpaymentPolicy: policy },
    });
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
    body: { name: `Card hook ${suffix}`, slug: `card-hook-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Marguerite",
      email: `m-${suffix}@example.test`,
      portalToken: crypto.randomUUID().replace(/-/g, "").padEnd(43, "x"),
    })
    .returning();
  contactId = contact?.id ?? "";

  // The connection a business saves in Settings. One row, enabled, which is
  // what tells the platform whose event this is and whose secret to check it
  // against.
  await db.insert(schema.paymentAccounts).values({
    organizationId: orgId,
    provider: "stripe",
    mode: "live",
    secretKey: secrets.seal(KEY),
    secretHint: secrets.hint(KEY),
    webhookSecret: secrets.seal(SECRET),
    enabled: true,
  });

  stripe = Bun.serve({
    port: 0,
    fetch: (req) => {
      const at = new URL(req.url);
      asked.push(at.pathname);
      if (stripeBroken) return new Response("upstream", { status: 503 });

      /*
       * Which session paid an intent.
       *
       * A refund arrives against the charge, and the payment row holds the
       * session id, so this is the hop between them. `sessionForIntent` is
       * the only caller and it asks the list endpoint with a filter, which
       * is exactly this shape.
       */
      if (
        at.pathname.endsWith("/checkout/sessions") &&
        at.searchParams.has("payment_intent")
      ) {
        return Response.json({
          data: sessionForPaymentIntent
            ? [{ id: sessionForPaymentIntent }]
            : [],
        });
      }

      const currency = (reportedCurrency ?? "usd").toLowerCase();

      // A payment intent, as the refund path asks for one.
      const intentAt = at.pathname.match(/\/payment_intents\/([^/]+)$/);
      if (intentAt) {
        const held = intents.get(decodeURIComponent(intentAt[1] ?? ""));
        return Response.json({
          currency,
          metadata: held?.invoiceId ? { invoice_id: held.invoiceId } : {},
          latest_charge: { amount_refunded: held?.refundedCents ?? 0 },
        });
      }

      const sessionId = decodeURIComponent(at.pathname.split("/").pop() ?? "");
      const invoiceId = sessionInvoice.get(sessionId);
      const body = JSON.parse(
        JSON.stringify({
          payment_status: "paid",
          amount_total: 0,
          currency,
          metadata: invoiceId ? { invoice_id: invoiceId } : {},
        }),
      ) as Record<string, unknown>;
      if (reportedAmount !== null) body.amount_total = reportedAmount;
      if (reportedFee !== null) {
        body.payment_intent = {
          latest_charge: { balance_transaction: { fee: reportedFee } },
        };
      }
      return Response.json(body);
    },
  });
  process.env.STRIPE_API_BASE = `http://localhost:${stripe.port}/v1`;
});

afterEach(() => {
  stripeBroken = false;
  reportedAmount = null;
  sessionForPaymentIntent = null;
  reportedCurrency = null;
  asked = [];
});

/**
 * A foreign organization this file plants, and then takes away.
 *
 * `makeOrganization` with no matching drop strands a row per run, and the
 * `leftovers` gate is right to fail on that. Deleting the organization is
 * all that is needed — the cascade takes whatever was planted under it.
 */
const planted: string[] = [];
async function anotherBusiness(id: string): Promise<string> {
  planted.push(id);
  return makeOrganization(id);
}

afterAll(async () => {
  stripe.stop(true);
  // Put back as found, and take this file's payment consumers with it: Bun
  // runs every file in one process, and a later suite's refund events were
  // reaching invoicing's consumer and its stand-in Stripe after this file
  // had finished.
  if (stripeBaseBefore === undefined)
    Reflect.deleteProperty(process.env, "STRIPE_API_BASE");
  else process.env.STRIPE_API_BASE = stripeBaseBefore;
  clearPaymentWebhooks();

  const invoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  const ids = invoices.map((i) => i.id);
  if (ids.length) {
    await db
      .delete(schema.payments)
      .where(inArray(schema.payments.invoiceId, ids));
  }
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  if (entries.length) {
    await db.delete(schema.journalLines).where(
      inArray(
        schema.journalLines.entryId,
        entries.map((e) => e.id),
      ),
    );
  }
  for (const [table, column] of [
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.customerCredits, schema.customerCredits.organizationId],
    [schema.paymentWebhookEvents, schema.paymentWebhookEvents.organizationId],
    [schema.paymentAccounts, schema.paymentAccounts.organizationId],
    [schema.ledgerSettings, schema.ledgerSettings.organizationId],
    [schema.exchangeRates, schema.exchangeRates.organizationId],
    [schema.invoicingSettings, schema.invoicingSettings.organizationId],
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

  if (planted.length) await dropOrganization(...planted);
});

/**
 * What Stripe kept comes out of the money in transit.
 *
 * The charge waits in transit gross and the payout arrives net, so with no
 * fee posted the difference stayed in transit for good.
 */
test("the processor's fee is posted out of transit beside the payment", async () => {
  const invoice = await invoiceFor(15_000);
  reportedAmount = 15_000;
  reportedFee = 465;
  try {
    const res = await deliver(
      invoicePaid(`evt_fee_${suffix}`, invoice.id, 15_000),
    );
    expect(res.status).toBe(200);
    const [payment] = await paymentsOn(invoice.id);
    expect(await postingsFor(payment?.id ?? "", "card-fee")).toEqual({
      [CORE_ACCOUNTS.paymentFees.code]: 465,
      [CORE_ACCOUNTS.inTransit.code]: -465,
    });
    expect(await ledgerBalances()).toBe(true);
  } finally {
    reportedFee = null;
  }
});

/**
 * The one that was broken. Everything else here guards an edge of it.
 */
test("an invoice paid by card is confirmed by somebody", async () => {
  const invoice = await invoiceFor(20_000);
  reportedAmount = 20_000;

  const eventId = `evt_paid_${suffix}`;
  const res = await deliver(invoicePaid(eventId, invoice.id, 20_000));
  expect(res.status).toBe(200);
  // Claimed by name, not merely answered 200 — the old bug answered 200 too.
  expect(await res.json()).toMatchObject({ ok: true, claimedBy: "pro-core" });

  // Stripe was asked whether the money exists rather than believed.
  expect(asked.some((p) => p.includes("/checkout/sessions/"))).toBe(true);

  const payments = await paymentsOn(invoice.id);
  expect(payments).toHaveLength(1);
  expect(payments[0]?.amountCents).toBe(20_000);
  expect(payments[0]?.method).toBe("stripe");
  expect(await statusOf(invoice.id)).toBe("paid");

  // Cash up, receivable down, by the same integer number of cents.
  const posted = await postingsFor(payments[0]?.id ?? "");
  expect(posted[CORE_ACCOUNTS.inTransit.code]).toBe(20_000);
  expect(posted[CORE_ACCOUNTS.accountsReceivable.code]).toBe(-20_000);
  expect(await ledgerBalances()).toBe(true);

  // And the platform wrote down who took it.
  const [record] = await db
    .select()
    .from(schema.paymentWebhookEvents)
    .where(
      and(
        eq(schema.paymentWebhookEvents.organizationId, orgId),
        eq(schema.paymentWebhookEvents.eventId, eventId),
      ),
    );
  expect(record?.claimedBy).toBe("pro-core");
});

test("the same event delivered again is applied once", async () => {
  const invoice = await invoiceFor(15_000);
  reportedAmount = 15_000;
  const raw = invoicePaid(`evt_retry_${suffix}`, invoice.id, 15_000);

  expect((await deliver(raw)).status).toBe(200);
  // Stripe retries until it gets a 2xx, and it re-signs each attempt.
  const again = await deliver(raw);
  expect(again.status).toBe(200);
  expect(await again.json()).toMatchObject({ duplicate: true });

  expect(await paymentsOn(invoice.id)).toHaveLength(1);
  expect(await ledgerBalances()).toBe(true);
});

test("the same charge under a new event id is still applied once", async () => {
  // The platform de-duplicates by event id; this module de-duplicates by
  // session id. Belt and braces, and this is the case only the second one
  // catches — the same charge announced twice under two event ids.
  const invoice = await invoiceFor(9_000);
  reportedAmount = 9_000;
  const session = `resent_${suffix}`;

  expect((await deliver(invoicePaid(session, invoice.id, 9_000))).status).toBe(
    200,
  );
  const second = JSON.stringify({
    id: `evt_other_${suffix}`,
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${session}`,
        payment_status: "paid",
        amount_total: 9_000,
        metadata: { invoice_id: invoice.id },
      },
    },
  });
  const res = await deliver(second);
  expect(res.status).toBe(200);
  // Still ours, still recorded once.
  expect(await res.json()).toMatchObject({ claimedBy: "pro-core" });
  expect(await paymentsOn(invoice.id)).toHaveLength(1);
});

test("a shop event is deliberately not claimed", async () => {
  // Claiming broadly is the original bug in reverse: this module swallowing an
  // event the Shop is waiting for, and the order never shipping.
  const eventId = `evt_order_${suffix}`;
  const res = await deliver(orderPaid(eventId, 4_500));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ claimedBy: null });

  const [record] = await db
    .select()
    .from(schema.paymentWebhookEvents)
    .where(
      and(
        eq(schema.paymentWebhookEvents.organizationId, orgId),
        eq(schema.paymentWebhookEvents.eventId, eventId),
      ),
    );
  // Unclaimed and written down, which is what the connections screen reads.
  expect(record?.claimedBy).toBeNull();
  // Nothing was asked of Stripe and nothing was posted.
  expect(asked).toEqual([]);
});

test("an overpayment becomes credit where the business holds credit", async () => {
  await setPolicy("credit");
  const invoice = await invoiceFor(10_000);
  reportedAmount = 12_500;

  const res = await deliver(
    invoicePaid(`evt_over_credit_${suffix}`, invoice.id, 12_500),
  );
  expect(res.status).toBe(200);

  const payments = await paymentsOn(invoice.id);
  expect(payments).toHaveLength(1);
  // Only what settles the invoice. Receivable must never go negative.
  expect(payments[0]?.amountCents).toBe(10_000);
  expect(await statusOf(invoice.id)).toBe("paid");

  const posted = await postingsFor(payments[0]?.id ?? "");
  expect(posted[CORE_ACCOUNTS.inTransit.code]).toBe(12_500);
  expect(posted[CORE_ACCOUNTS.accountsReceivable.code]).toBe(-10_000);
  expect(posted[CORE_ACCOUNTS.customerCredits.code]).toBe(-2_500);
  expect(await ledgerBalances()).toBe(true);

  // The subsidiary ledger behind that liability: Core's own, not a second one.
  expect(await creditBalanceFor(orgId, contactId)).toBe(2_500);
});

test("an overpayment is held, not credited, where the business refuses credit", async () => {
  await setPolicy("refuse");
  const before = await creditBalanceFor(orgId, contactId);
  const invoice = await invoiceFor(10_000);
  reportedAmount = 11_000;

  const res = await deliver(
    invoicePaid(`evt_over_refuse_${suffix}`, invoice.id, 11_000),
  );
  expect(res.status).toBe(200);

  const payments = await paymentsOn(invoice.id);
  expect(payments[0]?.amountCents).toBe(10_000);
  expect(await statusOf(invoice.id)).toBe("paid");

  const posted = await postingsFor(payments[0]?.id ?? "");
  expect(posted[CORE_ACCOUNTS.inTransit.code]).toBe(11_000);
  expect(posted[CORE_ACCOUNTS.accountsReceivable.code]).toBe(-10_000);
  // Held where somebody has to clear it, not offered back automatically.
  expect(posted["2310"]).toBe(-1_000);
  expect(posted[CORE_ACCOUNTS.customerCredits.code]).toBeUndefined();
  expect(await creditBalanceFor(orgId, contactId)).toBe(before);
  expect(await ledgerBalances()).toBe(true);
});

/**
 * The invoice was voided while the customer was on the checkout page.
 *
 * Voiding reverses the invoice's entry line for line, so the receivable is
 * already gone by the time the money lands. Treating the face value as still
 * owed credits a receivable that was reversed — driving it negative — and
 * writes a status that takes the invoice back out of void, which is a document
 * the business deliberately cancelled reappearing as paid.
 *
 * Nothing is owed, so nothing settles: the money is held where somebody has to
 * clear it, exactly as an overpayment is, and the void stands.
 */
test("a card payment for an invoice voided in the meantime is held, and the void stands", async () => {
  await setPolicy("refuse");
  const invoice = await invoiceFor(9_000);
  await db
    .update(schema.invoices)
    .set({ status: "void" })
    .where(eq(schema.invoices.id, invoice.id));
  reportedAmount = 9_000;

  const res = await deliver(
    invoicePaid(`evt_void_${suffix}`, invoice.id, 9_000),
  );
  expect(res.status).toBe(200);

  // A payment never un-voids an invoice.
  expect(await statusOf(invoice.id)).toBe("void");

  const payments = await paymentsOn(invoice.id);
  expect(payments).toHaveLength(1);
  expect(payments[0]?.amountCents).toBe(0);

  const posted = await postingsFor(payments[0]?.id ?? "");
  expect(posted[CORE_ACCOUNTS.inTransit.code]).toBe(9_000);
  // The void already took the receivable out. Crediting it again would leave
  // the business owed minus nine thousand by a customer.
  expect(posted[CORE_ACCOUNTS.accountsReceivable.code]).toBeUndefined();
  expect(posted["2310"]).toBe(-9_000);
  expect(await ledgerBalances()).toBe(true);
});

/**
 * And voided at the same moment, rather than before the event arrived.
 *
 * The handler reads the invoice, works out the status it will write, and only
 * then locks the row. A void committed in that gap was written back as paid.
 * The lock asks the status again, and a status that moved throws, so the
 * platform hands the event back and the retry reads the void.
 */
test("a card payment is refused under the lock when the invoice was voided since it was read", async () => {
  const invoice = await invoiceFor(4_000);
  await db
    .update(schema.invoices)
    .set({ status: "void" })
    .where(eq(schema.invoices.id, invoice.id));

  let refused = false;
  try {
    await db.transaction(async (tx) => {
      // The figures as they were read: open, nothing paid yet.
      await lockedPayments(tx, orgId, invoice.id, `ch_${suffix}`, 0, "open");
    });
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);
});

test("a rate that moved between issue and payment is accounted, not absorbed", async () => {
  await setPolicy("refuse");
  // A euro invoice in a dollar-keeping business. Raised when a euro was worth
  // $1.10, settled when it was worth $1.20 — the difference is currency, and
  // it is neither income earned nor a cost chosen.
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "EUR",
    rateMicro: 1_200_000,
    asOf: new Date(Date.now() - 60_000),
  });
  const invoice = await invoiceFor(10_000, {
    currency: "EUR",
    rateMicro: 1_100_000,
  });
  reportedAmount = 10_000;
  reportedCurrency = "eur";

  const res = await deliver(
    invoicePaid(`evt_fx_${suffix}`, invoice.id, 10_000),
  );
  expect(res.status).toBe(200);

  const payments = await paymentsOn(invoice.id);
  expect(payments[0]?.amountCents).toBe(10_000);
  expect(await statusOf(invoice.id)).toBe("paid");

  const posted = await postingsFor(payments[0]?.id ?? "");
  // Cash at today's rate, receivable cleared at the rate it was raised at.
  expect(posted[CORE_ACCOUNTS.inTransit.code]).toBe(12_000);
  expect(posted[CORE_ACCOUNTS.accountsReceivable.code]).toBe(-11_000);
  // The $10 gap: a gain, credited to the account both halves of the ledger use.
  expect(posted[CORE_ACCOUNTS.exchange.code]).toBe(-1_000);
  expect(await ledgerBalances()).toBe(true);
});

test("a consumer that throws hands its record back, so the retry is a real one", async () => {
  const invoice = await invoiceFor(7_000);
  const raw = invoicePaid(`evt_throw_${suffix}`, invoice.id, 7_000);

  // Stripe unreachable is not Stripe saying "not paid". Dropping it would
  // leave the money taken and the invoice open — the original failure.
  stripeBroken = true;
  const failed = await deliver(raw);
  expect(failed.status).toBe(500);
  expect(await paymentsOn(invoice.id)).toHaveLength(0);

  const records = await db
    .select()
    .from(schema.paymentWebhookEvents)
    .where(
      and(
        eq(schema.paymentWebhookEvents.organizationId, orgId),
        eq(schema.paymentWebhookEvents.eventId, `evt_throw_${suffix}`),
      ),
    );
  // Taken back, or the retry below would be deduped against a delivery that
  // did nothing.
  expect(records).toHaveLength(0);

  stripeBroken = false;
  reportedAmount = 7_000;
  const retried = await deliver(raw);
  expect(retried.status).toBe(200);
  expect(await retried.json()).toMatchObject({ claimedBy: "pro-core" });
  expect(await paymentsOn(invoice.id)).toHaveLength(1);
  expect(await statusOf(invoice.id)).toBe("paid");
  expect(await ledgerBalances()).toBe(true);
});

/**
 * The books refusing an entry, and everything else refusing with it.
 *
 * Core enforces the period lock inside `postJournalEntry`, so a card payment
 * taken after the books were closed through today is refused there and nowhere
 * earlier. Everything around the posting used to be its own write with a
 * compensating delete for company: the invoice was marked paid, the payment
 * row was inserted, the entry was refused, and the `catch` removed only the
 * payment row — leaving an invoice reading `paid` with no payment behind it
 * and nothing in the ledger at all. The other way round is worse: a failure
 * after the entry left the books holding a posting sourced `payment:<id>` for
 * a row the compensation had just deleted.
 *
 * Core's own payments route stopped trying to arrange this in a `catch` some
 * time ago and this path had not followed. The test is here rather than there
 * because the lock is Core's and the four writes are ours: a change to what
 * `postJournalEntry` refuses, or when, now fails loudly on this side.
 */
test("a payment the books refuse leaves no row, no status and no entry", async () => {
  const invoice = await invoiceFor(9_000);
  reportedAmount = 9_000;

  // Closed through today, so an entry dated now is inside the closed period.
  await db
    .insert(schema.ledgerSettings)
    .values({ organizationId: orgId, closedThrough: new Date() })
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: new Date() },
    });

  try {
    const refused = await deliver(
      invoicePaid(`evt_closed_${suffix}`, invoice.id, 9_000),
    );
    // A refusal the processor will retry, not a silent 200.
    expect(refused.status).toBe(500);

    expect(await paymentsOn(invoice.id)).toHaveLength(0);
    // The invoice is untouched: `paid` here would be a debt the business
    // believes is settled with nothing anywhere to say it was.
    expect(await statusOf(invoice.id)).toBe("open");
    const entries = await db
      .select({ id: schema.journalEntries.id })
      .from(schema.journalEntries)
      .where(
        and(
          eq(schema.journalEntries.organizationId, orgId),
          eq(schema.journalEntries.memo, `Payment for ${invoice.number}`),
        ),
      );
    expect(entries).toEqual([]);
  } finally {
    await db
      .delete(schema.ledgerSettings)
      .where(eq(schema.ledgerSettings.organizationId, orgId));
  }

  // And once the books are open again the retry settles it, whole.
  const retried = await deliver(
    invoicePaid(`evt_closed_${suffix}`, invoice.id, 9_000),
  );
  expect(retried.status).toBe(200);
  expect(await paymentsOn(invoice.id)).toHaveLength(1);
  expect(await statusOf(invoice.id)).toBe("paid");
  expect(await ledgerBalances()).toBe(true);
});

test("a forged signature is refused and records nothing", async () => {
  const invoice = await invoiceFor(6_000);
  const raw = invoicePaid(`evt_forged_${suffix}`, invoice.id, 6_000);

  // A real event body with a signature computed over a different secret: what
  // anybody who knows the address but not the secret can send.
  const wrong = await (async () => {
    const real = await signed(raw);
    /*
     * One digit of the signature changed, to something it was not.
     *
     * This used to write a literal `0` over the first digit, which is the
     * same digit one time in sixteen — and one run in sixteen therefore
     * delivered a *valid* signature, got the 200 a valid one deserves, and
     * failed claiming a forgery had been accepted. It happened in CI on
     * 21 September and sent somebody looking for a hole in the verifier.
     * Flipping the digit to a different one cannot collide.
     */
    return {
      ...real,
      "stripe-signature":
        real["stripe-signature"]?.replace(/v1=(.)/, (_, first) =>
          first === "0" ? "v1=1" : "v1=0",
        ) ?? "",
    };
  })();

  const res = await deliver(raw, wrong);
  expect(res.status).toBe(401);
  expect(await paymentsOn(invoice.id)).toHaveLength(0);
  expect(await statusOf(invoice.id)).toBe("open");
  expect(asked).toEqual([]);
});

test("an event for another business's invoice finds nothing", async () => {
  // The invoice id travels in metadata anybody paying could edit. The
  // organization comes from the connection the event was verified against, so
  // an id from somewhere else can only ever miss.
  const [stranger] = await db
    .insert(schema.invoices)
    .values({
      // A real organization, because a row belonging to nobody cannot
      // exist since the foreign key landed — and what this proves is that a
      // row belonging to *somebody else* is not returned.
      organizationId: await anotherBusiness(`${orgId}-not-mine`),
      number: `INV-${crypto.randomUUID().slice(0, 6)}`,
      status: "open",
      currency: "USD",
      subtotalCents: 5_000,
      taxCents: 0,
      totalCents: 5_000,
    })
    .returning();
  if (!stranger) throw new Error("could not create the other invoice");

  try {
    const res = await deliver(
      invoicePaid(`evt_stranger_${suffix}`, stranger.id, 5_000),
    );
    expect(res.status).toBe(200);
    // Unclaimed, so it is visible rather than silent.
    expect(await res.json()).toMatchObject({ claimedBy: null });
    expect(await paymentsOn(stranger.id)).toHaveLength(0);
  } finally {
    await db.delete(schema.invoices).where(eq(schema.invoices.id, stranger.id));
  }
});

/** A refunded charge, as Stripe sends one. */
const charged = (
  eventId: string,
  over: {
    refundedCents: number;
    paymentIntentId?: string;
    invoiceId?: string;
    refundId?: string;
  },
) => {
  intents.set(over.paymentIntentId ?? `pi_${eventId}`, {
    refundedCents: over.refundedCents,
    ...(over.invoiceId ? { invoiceId: over.invoiceId } : {}),
  });
  return JSON.stringify({
    id: eventId,
    type: "charge.refunded",
    data: {
      object: {
        id: `ch_${eventId}`,
        payment_intent: over.paymentIntentId ?? `pi_${eventId}`,
        amount_refunded: over.refundedCents,
        ...(over.invoiceId ? { metadata: { invoice_id: over.invoiceId } } : {}),
        refunds: { data: [{ id: over.refundId ?? `re_${eventId}` }] },
      },
    },
  });
};

/** The lines a refund posted, by account code. */
async function refundPostings(
  paymentId: string,
): Promise<Record<string, number>> {
  const rows = await db
    .select({
      code: schema.accounts.code,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .innerJoin(
      schema.accounts,
      eq(schema.accounts.id, schema.journalLines.accountId),
    )
    .where(eq(schema.journalEntries.source, `refund:${paymentId}`));
  const by: Record<string, number> = {};
  for (const row of rows) {
    by[row.code] = (by[row.code] ?? 0) + row.debitCents - row.creditCents;
  }
  return by;
}

/**
 * The money going back out, which nothing recorded.
 *
 * A customer paid an invoice by card and the business refunded them — in
 * Stripe's own dashboard, which is where a refund is actually done. Stripe
 * sent `charge.refunded`, this module recognised only a completed checkout,
 * and the event was dropped: the invoice went on reading paid, the ledger
 * went on holding the cash, and the books said the business had money it had
 * given back. Nothing anywhere in the product recorded a gateway refund
 * against an invoice. Found 2026-09-28.
 */
test("a refund taken in Stripe reopens the invoice and takes the cash back out", async () => {
  const invoice = await invoiceFor(10_000);
  // Stripe is asked whether that session was really paid, and for how much.
  reportedAmount = 10_000;
  const paid = await deliver(
    invoicePaid(`ev-ref-${suffix}`, invoice.id, 10_000),
  );
  expect(paid.status).toBe(200);
  expect(await statusOf(invoice.id)).toBe("paid");

  // The charge carries the invoice id, which is what a checkout opened from
  // 2026-09-28 puts on its payment intent. No lookup needed.
  const back = await deliver(
    charged(`ev-back-${suffix}`, {
      refundedCents: 10_000,
      invoiceId: invoice.id,
    }),
  );
  expect(back.status).toBe(200);

  // Owed again. A refund undoes the payment, not the sale: the debt returns,
  // and a business that meant to cancel the sale raises a credit note.
  expect(await statusOf(invoice.id)).toBe("open");

  const rows = await paymentsOn(invoice.id);
  const refunds = rows.filter((r) => r.amountCents < 0);
  expect(refunds).toHaveLength(1);
  expect(refunds[0]?.amountCents).toBe(-10_000);
  // The original stands. What happened is that money arrived and later left,
  // and a row that disappears takes the first half of that with it.
  expect(rows.filter((r) => r.amountCents > 0)).toHaveLength(1);

  // Dr receivable, Cr in transit — the payment's entry, reversed. The money
  // goes back out of the processor's balance, never out of the till.
  expect(await refundPostings(refunds[0]?.id ?? "")).toEqual({
    [CORE_ACCOUNTS.accountsReceivable.code]: 10_000,
    [CORE_ACCOUNTS.inTransit.code]: -10_000,
  });
  expect(await ledgerBalances()).toBe(true);

  // Stripe re-sends on every retry, and the second delivery must change
  // nothing: one refund, one row.
  const again = await deliver(
    charged(`ev-back-${suffix}`, {
      refundedCents: 10_000,
      invoiceId: invoice.id,
    }),
  );
  expect(again.status).toBe(200);
  expect(
    (await paymentsOn(invoice.id)).filter((r) => r.amountCents < 0),
  ).toHaveLength(1);
});

test("a charge with no invoice on it is matched through the session that paid it", async () => {
  const invoice = await invoiceFor(4_000);
  const sessionId = `cs_ev-old-${suffix}`;
  reportedAmount = 4_000;
  const paid = await deliver(
    invoicePaid(`ev-old-${suffix}`, invoice.id, 4_000),
  );
  expect(paid.status).toBe(200);

  // A charge made before the invoice id was put on the payment intent. The
  // only route to the invoice is intent → session → the payment row that
  // holds the session id as its gateway reference.
  sessionForPaymentIntent = sessionId;
  const back = await deliver(
    charged(`ev-oldback-${suffix}`, { refundedCents: 4_000 }),
  );
  expect(back.status).toBe(200);
  expect(asked.some((path) => path.endsWith("/checkout/sessions"))).toBe(true);
  expect(await statusOf(invoice.id)).toBe("open");
});

test("a partial refund leaves the rest paid, and a second one is its own row", async () => {
  const invoice = await invoiceFor(10_000);
  // Stripe is asked whether that session was really paid, and for how much.
  reportedAmount = 10_000;
  await deliver(invoicePaid(`ev-part-${suffix}`, invoice.id, 10_000));

  const first = await deliver(
    charged(`ev-p1-${suffix}`, {
      refundedCents: 3_000,
      invoiceId: invoice.id,
      refundId: `re_one_${suffix}`,
    }),
  );
  expect(first.status).toBe(200);
  expect(await statusOf(invoice.id)).toBe("partial");

  /*
   * Stripe sends the whole charge again with `amount_refunded` grown, so what
   * is new is the difference. Keying on the charge rather than the refund
   * would record the first and silently drop the second, which is money given
   * back that the books never saw.
   */
  const second = await deliver(
    charged(`ev-p2-${suffix}`, {
      refundedCents: 10_000,
      invoiceId: invoice.id,
      refundId: `re_two_${suffix}`,
    }),
  );
  expect(second.status).toBe(200);
  expect(await statusOf(invoice.id)).toBe("open");

  const refunds = (await paymentsOn(invoice.id)).filter(
    (r) => r.amountCents < 0,
  );
  expect(refunds.map((r) => r.amountCents).sort((a, b) => a - b)).toEqual([
    -7_000, -3_000,
  ]);
  expect(await ledgerBalances()).toBe(true);
});

test("a refund on a charge this business never took is left for whoever took it", async () => {
  sessionForPaymentIntent = null;
  const back = await deliver(
    charged(`ev-theirs-${suffix}`, { refundedCents: 2_500 }),
  );
  // Answered, because the platform records every delivery — but not claimed,
  // which is the difference between this and the silent 200 that started all
  // of it. A refund against a charge the Shop took is the Shop's.
  expect(back.status).toBe(200);
});

/**
 * One charge announced under ten event ids, all at once.
 *
 * The platform's door dedupes by event id, so each of these is dispatched.
 * The module's own check on the session was a read in front of the commit,
 * so every one of them recorded the payment.
 */
test("one charge under ten event ids at once is applied once", async () => {
  const invoice = await invoiceFor(8_000);
  reportedAmount = 8_000;
  sessionInvoice.set(`cs_ten_${suffix}`, invoice.id);
  const raw = (i: number) =>
    JSON.stringify({
      id: `evt_ten_${i}_${suffix}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: `cs_ten_${suffix}`,
          payment_status: "paid",
          amount_total: 8_000,
          metadata: { invoice_id: invoice.id },
        },
      },
    });
  const answers = await Promise.all(
    Array.from({ length: 10 }, (_, i) => deliver(raw(i))),
  );
  expect(answers.every((r) => r.status === 200)).toBe(true);
  expect(await paymentsOn(invoice.id)).toHaveLength(1);
  expect(await ledgerBalances()).toBe(true);
}, 30_000);

/**
 * Two refunds of one charge landing together give back what was refunded.
 *
 * Each counts what is new from what was already given back, and both counted
 * from nothing: £30 and then £100 in total became £130 given back on a £100
 * charge. The loser is now refused with a 500, which is the processor's cue
 * to send it again — and the retry, counting from the winner, is right.
 */
test("two refunds of one charge at once give back no more than was refunded", async () => {
  const invoice = await invoiceFor(10_000);
  reportedAmount = 10_000;
  await deliver(invoicePaid(`ev-two-${suffix}`, invoice.id, 10_000));

  const events = [
    charged(`ev-two-a-${suffix}`, {
      refundedCents: 3_000,
      invoiceId: invoice.id,
      refundId: `re_two_a_${suffix}`,
    }),
    charged(`ev-two-b-${suffix}`, {
      refundedCents: 10_000,
      invoiceId: invoice.id,
      refundId: `re_two_b_${suffix}`,
    }),
  ];
  const answers = await Promise.all(events.map((raw) => deliver(raw)));
  // Whichever was refused is retried, as the processor would.
  for (const [i, res] of answers.entries()) {
    if (res.status !== 200) {
      expect((await deliver(events[i] as string)).status).toBe(200);
    }
  }

  const back = (await paymentsOn(invoice.id))
    .filter((r) => r.amountCents < 0)
    .reduce((s, r) => s + r.amountCents, 0);
  expect(back).toBe(-10_000);
  expect(await ledgerBalances()).toBe(true);
}, 30_000);

/**
 * A real paid session, named against somebody else's bill.
 *
 * Stripe was asked whether the session in the message was paid and for how
 * much, and never which invoice it was for. So a paid session for one bill —
 * or a shop order — named in a message against another bill of the same
 * figure settled that one as well. The session as Stripe holds it says which
 * invoice our checkout opened it for, and that is what has to match.
 */
test("a paid session named against a different invoice settles nothing", async () => {
  const paidFor = await invoiceFor(5_000);
  const namedIn = await invoiceFor(5_000);
  reportedAmount = 5_000;

  const raw = invoicePaid(`evt_swap_${suffix}`, namedIn.id, 5_000);
  // Stripe's own record of that session: opened for the other bill.
  sessionInvoice.set(`cs_evt_swap_${suffix}`, paidFor.id);

  const res = await deliver(raw);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ claimedBy: null });
  expect(await paymentsOn(namedIn.id)).toHaveLength(0);
  expect(await statusOf(namedIn.id)).toBe("open");
});

test("a session paid in another currency does not settle an invoice at the same number", async () => {
  const invoice = await invoiceFor(5_000, { currency: "EUR" });
  reportedAmount = 5_000;
  // Stripe says dollars; the invoice asks for euros.
  reportedCurrency = "usd";

  const res = await deliver(
    invoicePaid(`evt_cur_${suffix}`, invoice.id, 5_000),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ claimedBy: null });
  expect(await paymentsOn(invoice.id)).toHaveLength(0);
});

/**
 * The refund side believed its message entirely.
 *
 * The invoice came off the charge's metadata in the body and the amount off
 * `amount_refunded` in the body, and Stripe was never asked either. Now the
 * intent is fetched and its figure is the one the books take.
 */
test("a refund message larger than Stripe's figure gives back only what Stripe says", async () => {
  const invoice = await invoiceFor(10_000);
  reportedAmount = 10_000;
  await deliver(invoicePaid(`ev-big-${suffix}`, invoice.id, 10_000));

  const raw = charged(`ev-bigback-${suffix}`, {
    refundedCents: 10_000,
    invoiceId: invoice.id,
  });
  // What Stripe actually refunded on that intent.
  intents.set(`pi_ev-bigback-${suffix}`, {
    refundedCents: 2_000,
    invoiceId: invoice.id,
  });

  expect((await deliver(raw)).status).toBe(200);
  expect(asked.some((p) => p.includes("/payment_intents/"))).toBe(true);
  const back = (await paymentsOn(invoice.id)).filter((r) => r.amountCents < 0);
  expect(back.map((r) => r.amountCents)).toEqual([-2_000]);
  expect(await statusOf(invoice.id)).toBe("partial");
  expect(await ledgerBalances()).toBe(true);
});

test("a refund naming an invoice Stripe does not tie to that charge moves nothing", async () => {
  const invoice = await invoiceFor(6_000);
  reportedAmount = 6_000;
  await deliver(invoicePaid(`ev-tie-${suffix}`, invoice.id, 6_000));

  // The body names the invoice; Stripe's intent carries no invoice and no
  // session of ours paid it.
  const raw = charged(`ev-tieback-${suffix}`, {
    refundedCents: 6_000,
    invoiceId: invoice.id,
  });
  intents.set(`pi_ev-tieback-${suffix}`, { refundedCents: 6_000 });
  sessionForPaymentIntent = null;

  const res = await deliver(raw);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ claimedBy: null });
  expect(
    (await paymentsOn(invoice.id)).filter((r) => r.amountCents < 0),
  ).toHaveLength(0);
  expect(await statusOf(invoice.id)).toBe("paid");
});

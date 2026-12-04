import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema, sql } from "@sentrello/db";
import { creditBalanceFor } from "@sentrello/db/customer-credit";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  postInvoiceIssued,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { ensurePortalToken } from "@sentrello/db/portal";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest, secrets } from "@sentrello/module-sdk";
import { runAutopay, spendHeldCredit } from "./autopay";
import { runDunning } from "./dunning";
import subscriptions from "./index";
import {
  autopayOptOuts,
  cardsOnFile,
  chargeAttempts,
  dunningCycles,
  dunningSettings,
} from "./schema";

/**
 * Automatic collection, walked through with the clock and the processor in
 * hand. The processor is a stand-in on localhost that keeps the same books a
 * real one would — which intents exist, what each idempotency key already
 * answered — because the property under test is exactly that this module
 * never asks it to move money twice.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
process.env.SENTRELLO_BASE_URL ||= "http://localhost:5990";

const app = registerForTest(subscriptions);

const DAY_MS = 24 * 60 * 60 * 1000;
const daysOn = (n: number, from = new Date()) =>
  new Date(from.getTime() + n * DAY_MS);

/**
 * Today, at ten in the morning, because the sweeps ask what hour it is.
 *
 * A chase goes out at eight in the morning *where the business is*, so the hour
 * on the clock decides whether a letter or a card attempt happens at all. These
 * calls passed `new Date()` and were therefore green all afternoon and red
 * between midnight and eight — a suite that depends on the hour somebody happens
 * to run it is not a suite. `dunning.test.ts` has had this helper since the gate
 * was added; this file is the half that was missed, and it failed the first time
 * anything ran after midnight.
 *
 * The day is today's, because every date here is an offset from now and the
 * arithmetic has to stay true.
 */
function businessMorning(): Date {
  const at = new Date();
  at.setUTCHours(10, 0, 0, 0);
  return at;
}

let orgId: string;
let userId: string;
let headers: Headers;
let contactId: string;

/** Every letter the fake mail server accepted. */
const outbox: { to: string; subject: string; html: string }[] = [];
const mailer = {
  send: async (m: { to: string; subject: string; html: string }) => {
    outbox.push(m);
  },
};

// ---------------------------------------------------------------------------
// The stand-in processor
// ---------------------------------------------------------------------------

/** Whether the next charge is approved. */
let approve = true;
/** Every POST /payment_intents that arrived, in order. */
const charges: { key: string | null; id: string; params: URLSearchParams }[] =
  [];
/**
 * What the processor kept on the next charge, reported only when the charge
 * asks for its balance transaction — as the real one does.
 */
let feeOnNext: number | null = null;
/** Whether the next charge succeeds and the processor then answers 500. */
let answerFailsAfterCharging = false;
/** What each intent looks like when asked about later. */
const intents = new Map<string, Record<string, unknown>>();

const stripe = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "POST" && path === "/payment_intents") {
      const params = new URLSearchParams(await req.text());
      const key = req.headers.get("idempotency-key");
      // The real processor's promise: the same key gets the original
      // answer, not a second charge.
      const replay = key ? charges.find((c) => c.key === key) : undefined;
      if (replay) {
        const intent = intents.get(replay.id) ?? {};
        return intent.status === "succeeded"
          ? Response.json(intent)
          : Response.json(
              { error: { message: "declined", payment_intent: intent } },
              { status: 402 },
            );
      }
      const id = `pi_${suffix}_${charges.length + 1}`;
      charges.push({ key, id, params });
      if (!approve) {
        intents.set(id, {
          id,
          status: "requires_payment_method",
          last_payment_error: { message: "Your card was declined." },
        });
        return Response.json(
          {
            error: {
              message: "Your card was declined.",
              payment_intent: { id },
            },
          },
          { status: 402 },
        );
      }
      const intent: Record<string, unknown> = {
        id,
        status: "succeeded",
        amount_received: Number(params.get("amount")),
      };
      if (
        feeOnNext !== null &&
        params.get("expand[]") === "latest_charge.balance_transaction"
      ) {
        intent.latest_charge = { balance_transaction: { fee: feeOnNext } };
      }
      intents.set(id, intent);
      if (answerFailsAfterCharging) {
        // The charge went through; the answer saying so did not.
        return Response.json(
          { error: { message: "An error occurred with our connection." } },
          { status: 500 },
        );
      }
      return Response.json(intent);
    }

    if (req.method === "GET" && path.startsWith("/payment_intents/")) {
      const intent = intents.get(path.split("/")[2] ?? "");
      return intent
        ? Response.json(intent)
        : Response.json(
            { error: { message: "no such intent" } },
            { status: 404 },
          );
    }

    if (req.method === "POST" && path === "/customers") {
      return Response.json({ id: `cus_${suffix}` });
    }

    if (req.method === "POST" && path === "/checkout/sessions") {
      const params = new URLSearchParams(await req.text());
      const id = `cs_${suffix}_setup`;
      intents.set(id, {
        id,
        mode: params.get("mode"),
        status: "complete",
        customer: params.get("customer"),
        metadata: { contact_id: params.get("metadata[contact_id]") },
        setup_intent: {
          status: "succeeded",
          payment_method: `pm_${suffix}`,
          customer: params.get("customer"),
        },
      });
      return Response.json({ id, url: `https://processor.test/setup/${id}` });
    }

    if (req.method === "GET" && path.startsWith("/checkout/sessions/")) {
      const session = intents.get(path.split("/")[3] ?? "");
      return session
        ? Response.json(session)
        : Response.json(
            { error: { message: "no such session" } },
            { status: 404 },
          );
    }

    if (req.method === "GET" && path.startsWith("/payment_methods/")) {
      return Response.json({
        card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2032 },
      });
    }

    return Response.json(
      { error: { message: `unexpected ${path}` } },
      { status: 404 },
    );
  },
});

/*
 * Put back afterwards, because it is the whole process's.
 *
 * `STRIPE_API_BASE` is one variable and two suites write it — this one and
 * the shop's fee catch-up. `bun test` walks the tree in directory order, not
 * alphabetically, so a suite that leaves it pointing at a server it has since
 * stopped hands the next one a dead address, and which suite that is changes
 * as files are added.
 */
const stripeBaseWas = process.env.STRIPE_API_BASE;

beforeAll(async () => {
  // 127.0.0.1 rather than `localhost`: the name resolves to two addresses and
  // a connection refused on one of them is a test failing for the weather.
  process.env.STRIPE_API_BASE = `http://127.0.0.1:${stripe.port}`;

  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );

  const signUp = await signUpAsOwner({
    email: `autopay-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Autopay ${suffix}`, slug: `autopay-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // The connection, sealed the way Settings → Connections stores it.
  await db.insert(schema.paymentAccounts).values({
    organizationId: orgId,
    provider: "stripe",
    mode: "test",
    enabled: true,
    publicKey: "pk_test_stub",
    secretKey: secrets.seal("sk_test_stub"),
    lastTestOk: true,
  });

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Meadow Gym",
      email: "billing@meadow.test",
    })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  contactId = contact.id;
});

afterAll(async () => {
  stripe.stop(true);
  // `Reflect.deleteProperty` rather than `delete`, which the linter refuses,
  // and rather than assigning undefined, which leaves the string "undefined"
  // behind — a perfectly valid-looking value that is not a URL.
  if (stripeBaseWas === undefined)
    Reflect.deleteProperty(process.env, "STRIPE_API_BASE");
  else process.env.STRIPE_API_BASE = stripeBaseWas;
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
    [chargeAttempts, chargeAttempts.organizationId],
    [cardsOnFile, cardsOnFile.organizationId],
    [autopayOptOuts, autopayOptOuts.organizationId],
    [dunningCycles, dunningCycles.organizationId],
    [dunningSettings, dunningSettings.organizationId],
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.customerCredits, schema.customerCredits.organizationId],
    [schema.ledgerSettings, schema.ledgerSettings.organizationId],
    [schema.payments, schema.payments.organizationId],
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.recurringProfiles, schema.recurringProfiles.organizationId],
    [schema.paymentAccounts, schema.paymentAccounts.organizationId],
    [schema.billableItems, schema.billableItems.organizationId],
    [schema.contacts, schema.contacts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

// ---------------------------------------------------------------------------
// The scheduler's leavings, and other small hands
// ---------------------------------------------------------------------------

async function makeSubscription(withContactId = contactId) {
  const plan = await app.request("http://localhost/api/subscriptions/plans", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Club ${crypto.randomUUID().slice(0, 4)}`,
      unitPriceCents: 2_500,
      billingInterval: "monthly",
    }),
  });
  const { plan: made } = (await plan.json()) as { plan: { id: string } };
  const res = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId: withContactId, planItemId: made.id }),
  });
  expect(res.status).toBe(201);
  const { subscription } = (await res.json()) as {
    subscription: { id: string; planItemId: string };
  };
  return subscription;
}

async function billed(
  profileId: string,
  issuedOn: Date,
  totalCents = 2_500,
  withContactId = contactId,
): Promise<{ id: string; number: string }> {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: withContactId,
      number: `SUB-${crypto.randomUUID().slice(0, 8)}`,
      status: "open",
      issueDate: issuedOn,
      dueDate: daysOn(30, issuedOn),
      subtotalCents: totalCents,
      totalCents,
    })
    .returning();
  if (!invoice) throw new Error("could not raise test invoice");
  await postInvoiceIssued(orgId, { ...invoice, taxCents: 0 });
  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId,
    periodStart: issuedOn,
    periodEnd: daysOn(30, issuedOn),
    invoiceId: invoice.id,
  });
  return invoice;
}

/** A card the customer already saved, as the portal flow leaves it. */
async function cardSaved(withContactId = contactId) {
  await db
    .insert(cardsOnFile)
    .values({
      organizationId: orgId,
      contactId: withContactId,
      provider: "stripe",
      mode: "test",
      customerRef: `cus_${suffix}`,
      methodRef: `pm_${suffix}`,
      brand: "visa",
      last4: "4242",
      consentedAt: new Date(),
    })
    .onConflictDoNothing();
}

async function invoiceRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, id));
  return row;
}

async function profileRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, id));
  return row;
}

async function cycleFor(profileId: string) {
  const [cycle] = await db
    .select()
    .from(dunningCycles)
    .where(eq(dunningCycles.profileId, profileId));
  return cycle;
}

/** Detach earlier tests' invoices so each sweep hears only its own. */
async function quiet() {
  await db
    .update(dunningCycles)
    .set({ state: "recovered", nextAttemptAt: null, closedAt: new Date() })
    .where(
      and(
        eq(dunningCycles.organizationId, orgId),
        eq(dunningCycles.state, "collecting"),
      ),
    );
  await db
    .delete(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.organizationId, orgId));
}

/** Σdebits − Σcredits across the whole ledger. Zero or the books lie. */
async function trialBalance(): Promise<number> {
  const [row] = await db
    .select({
      drift: sql<number>`coalesce(sum(${schema.journalLines.debitCents} - ${schema.journalLines.creditCents}), 0)::int`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));
  return row?.drift ?? 0;
}

// ---------------------------------------------------------------------------

test("a saved card is charged when the invoice is raised, and the books balance", async () => {
  feeOnNext = 103;
  await cardSaved();
  const sub = await makeSubscription();
  const invoice = await billed(sub.id, new Date());

  outbox.length = 0;
  const before = charges.length;
  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.charged).toBe(1);
  expect(charges.length).toBe(before + 1);

  expect((await invoiceRow(invoice.id))?.status).toBe("paid");
  const paid = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(paid).toHaveLength(1);
  expect(paid[0]?.amountCents).toBe(2_500);
  expect(paid[0]?.method).toBe("stripe");

  // The financial event reached the ledger, balanced.
  expect(await trialBalance()).toBe(0);

  // And into Payments in Transit, where a card charge waits for the payout —
  // not Cash, which nobody handed anything to.
  const [debited] = await db
    .select({ code: schema.accounts.code })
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
        eq(schema.journalEntries.memo, `Payment for ${invoice.number}`),
        sql`${schema.journalLines.debitCents} > 0`,
      ),
    );
  expect(debited?.code).toBe("1080");

  // And what the processor kept comes out of transit beside it, or the
  // payout, arriving net, would leave the fee there for good.
  const [payment] = paid;
  const fee = await db
    .select({
      code: schema.accounts.code,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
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
    .where(eq(schema.journalEntries.source, `card-fee:${payment?.id}`));
  expect(fee).toEqual(
    expect.arrayContaining([
      { code: "6850", debitCents: 103, creditCents: 0 },
      { code: "1080", debitCents: 0, creditCents: 103 },
    ]),
  );
  feeOnNext = null;

  // The customer heard about their money moving.
  expect(outbox.some((m) => m.subject.startsWith("Receipt"))).toBe(true);
});

/**
 * A charge in another currency reaches the books in the business's own.
 *
 * The charge was posted at face value, so a subscription priced in euros put
 * euro cents into a dollar ledger — and cleared receivable by a figure it was
 * never raised at.
 */
test("a charge in euros is posted at the invoice's own rate", async () => {
  const [fresh] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Euro Customer",
      email: `euro-${crypto.randomUUID()}@example.test`,
    })
    .returning();
  if (!fresh) throw new Error("no contact");
  await cardSaved(fresh.id);
  const sub = await makeSubscription(fresh.id);
  const issuedOn = new Date();
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: fresh.id,
      number: `EUR-${crypto.randomUUID().slice(0, 8)}`,
      status: "open",
      currency: "EUR",
      rateMicro: 1_100_000,
      issueDate: issuedOn,
      dueDate: daysOn(30, issuedOn),
      subtotalCents: 2_000,
      totalCents: 2_000,
    })
    .returning();
  if (!invoice) throw new Error("no invoice");
  await postInvoiceIssued(orgId, { ...invoice, taxCents: 0 });
  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId: sub.id,
    periodStart: issuedOn,
    periodEnd: daysOn(30, issuedOn),
    invoiceId: invoice.id,
  });

  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.charged).toBe(1);
  const [payment] = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  const lines = await db
    .select({
      code: schema.accounts.code,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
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
    .where(eq(schema.journalEntries.source, `payment:${payment?.id}`));
  // €20.00 at 1.10 is $22.00, on both sides.
  expect(lines).toEqual(
    expect.arrayContaining([
      { code: "1080", debitCents: 2_200, creditCents: 0 },
      { code: "1100", debitCents: 0, creditCents: 2_200 },
    ]),
  );
});

/**
 * A foreign invoice paid partly by hand and the rest by card clears to nothing.
 *
 * €100.02 at 1.5 went on Receivables as $150.03. €10.01 paid by hand cleared
 * the $15.02 it was worth, and the card's €90.01, converted on its own, cleared
 * $135.02 — two half cents rounded up twice, and Receivables a cent below
 * nothing on an invoice paid in full.
 */
test("a euro invoice paid in parts leaves nothing on Receivables", async () => {
  const [fresh] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Euro Part Payer",
      email: `euro-part-${crypto.randomUUID()}@example.test`,
    })
    .returning();
  if (!fresh) throw new Error("no contact");
  await cardSaved(fresh.id);
  const sub = await makeSubscription(fresh.id);
  const issuedOn = new Date();
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: fresh.id,
      number: `EUR-${crypto.randomUUID().slice(0, 8)}`,
      status: "partial",
      currency: "EUR",
      rateMicro: 1_500_000,
      issueDate: issuedOn,
      dueDate: daysOn(30, issuedOn),
      subtotalCents: 10_002,
      totalCents: 10_002,
    })
    .returning();
  if (!invoice) throw new Error("no invoice");
  await postInvoiceIssued(orgId, { ...invoice, taxCents: 0 });
  // The part paid by hand, cleared the way the payments route clears it.
  const [byHand] = await db
    .insert(schema.payments)
    .values({
      organizationId: orgId,
      invoiceId: invoice.id,
      amountCents: 1_001,
      method: "manual",
    })
    .returning();
  const [ar, bank] = await Promise.all([
    ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
    ensureAccount(orgId, CORE_ACCOUNTS.cash),
  ]);
  await postJournalEntry(orgId, "By hand", `payment:${byHand?.id}`, [
    { accountId: bank, debitCents: 1_502 },
    { accountId: ar, creditCents: 1_502 },
  ]);
  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId: sub.id,
    periodStart: issuedOn,
    periodEnd: daysOn(30, issuedOn),
    invoiceId: invoice.id,
  });

  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.charged).toBe(1);
  const payments = await db
    .select({
      id: schema.payments.id,
      amountCents: schema.payments.amountCents,
    })
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(payments.map((p) => p.amountCents).sort()).toEqual([1_001, 9_001]);
  expect((await invoiceRow(invoice.id))?.status).toBe("paid");

  const [left] = await db
    .select({
      cents: sql<number>`coalesce(sum(${schema.journalLines.debitCents} - ${schema.journalLines.creditCents}), 0)::int`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalLines.accountId, ar),
        inArray(schema.journalEntries.source, [
          `invoice:${invoice.id}`,
          ...payments.map((p) => `payment:${p.id}`),
        ]),
      ),
    );
  expect(left?.cents).toBe(0);
  expect(await trialBalance()).toBe(0);
});

/**
 * The renewal receipt already links this invoice's own portal; a subscriber
 * who also buys from the Shop or books appointments has no way to learn that
 * from here otherwise. That is the one reason this receipt — unlike dunning,
 * unlike the one-off card request — also carries the unified account link.
 */
test("a successful renewal receipt also points at the unified account page", async () => {
  const [fresh] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Renewal Customer",
      email: `renewal-${crypto.randomUUID()}@example.test`,
    })
    .returning();
  if (!fresh) throw new Error("could not create test contact");
  await ensurePortalToken(fresh);
  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, fresh.id));
  if (!contact?.portalToken) throw new Error("no portal token minted");

  await cardSaved(fresh.id);
  const sub = await makeSubscription(fresh.id);
  await billed(sub.id, new Date(), 2_500, fresh.id);

  outbox.length = 0;
  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.charged).toBe(1);

  const receipt = outbox.find(
    (m) => m.to === contact.email && m.subject.startsWith("Receipt"),
  );
  expect(receipt).toBeTruthy();
  expect(receipt?.html).toContain(
    `${process.env.SENTRELLO_BASE_URL}/account/${contact.portalToken}`,
  );
  expect(receipt?.html).toContain("everything you have with us");
  // Inside the page: it used to follow `</html>`.
  expect(receipt?.html.trimEnd().endsWith("</html>")).toBe(true);
});

test("a receipt for the rest of a part-paid invoice says it is settled", async () => {
  const [fresh] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Part Payer",
      email: `part-${crypto.randomUUID()}@example.test`,
    })
    .returning();
  if (!fresh) throw new Error("could not create test contact");
  await cardSaved(fresh.id);
  const sub = await makeSubscription(fresh.id);
  const invoice = await billed(sub.id, new Date(), 2_500, fresh.id);
  // Ten paid by hand earlier; the card is charged the fifteen left.
  await db.insert(schema.payments).values({
    organizationId: orgId,
    invoiceId: invoice.id,
    amountCents: 1_000,
    method: "manual",
  });

  outbox.length = 0;
  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.charged).toBe(1);
  const receipt = outbox.find(
    (m) => m.to === fresh.email && m.subject.startsWith("Receipt"),
  );
  // Total less the charge would have said ten was still owed.
  expect(receipt?.html).toContain("settled in full");
  expect(receipt?.html).not.toContain("Still outstanding");
});

test("a replayed sweep charges exactly once — the slot is already taken", async () => {
  const before = charges.length;
  const again = await runAutopay(businessMorning(), mailer);
  expect(again.charged).toBe(0);
  expect(charges.length).toBe(before);
  await quiet();
});

test("a run that died mid-charge is settled by asking, never by charging again", async () => {
  const sub = await makeSubscription();
  const invoice = await billed(sub.id, new Date());

  // The crash: the intent succeeded at the processor, the answer never
  // arrived, the claimed row still says "charging".
  const orphan = `pi_${suffix}_orphan`;
  intents.set(orphan, {
    id: orphan,
    status: "succeeded",
    amount_received: 2_500,
  });
  await db.insert(chargeAttempts).values({
    organizationId: orgId,
    profileId: sub.id,
    invoiceId: invoice.id,
    attemptKey: "initial",
    state: "charging",
    reference: orphan,
    amountCents: 2_500,
  });

  const before = charges.length;
  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.charged).toBe(1);
  // Settled from the processor's answer — no new charge was asked for.
  expect(charges.length).toBe(before);
  const paid = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(paid).toHaveLength(1);
  expect(paid[0]?.gatewayRef).toBe(orphan);
  expect(await trialBalance()).toBe(0);
  await quiet();
});

test("a declined card opens the dunning cycle that same morning", async () => {
  const sub = await makeSubscription();
  const invoice = await billed(sub.id, new Date());

  approve = false;
  outbox.length = 0;
  const tally = await runAutopay(businessMorning(), mailer);
  approve = true;
  expect(tally.failed).toBe(1);

  // One flow: the decline entered the existing cycle, not a parallel one.
  const cycle = await cycleFor(sub.id);
  expect(cycle?.state).toBe("collecting");
  expect(cycle?.invoiceId).toBe(invoice.id);
  expect((await profileRow(sub.id))?.status).toBe("past_due");
  expect(outbox.some((m) => m.subject.includes("didn't go through"))).toBe(
    true,
  );

  // No money moved: no payment, invoice open, books balanced.
  expect((await invoiceRow(invoice.id))?.status).toBe("open");
  expect(
    await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceId, invoice.id)),
  ).toHaveLength(0);
  expect(await trialBalance()).toBe(0);

  // -- three days on, the retry tries the card first, and it works now -----
  outbox.length = 0;
  const later = daysOn(3, businessMorning());
  const chased = await runDunning(later, mailer);
  expect(chased.recovered).toBe(1);

  expect((await invoiceRow(invoice.id))?.status).toBe("paid");
  expect((await profileRow(sub.id))?.status).toBe("active");
  expect((await cycleFor(sub.id))?.state).toBe("recovered");
  expect(await trialBalance()).toBe(0);
  // Recovered by the card, so no "still unpaid" letter went out — the
  // receipt is the good news.
  expect(outbox.some((m) => m.subject.includes("Still unpaid"))).toBe(false);
  expect(outbox.some((m) => m.subject.startsWith("Receipt"))).toBe(true);
  await quiet();
});

test("an attempt that failed does not fail again in the same slot", async () => {
  const sub = await makeSubscription();
  await billed(sub.id, new Date());

  approve = false;
  const first = await runAutopay(businessMorning(), mailer);
  expect(first.failed).toBe(1);
  const before = charges.length;
  // The same morning replayed: the initial slot already holds its failure.
  const again = await runAutopay(businessMorning(), mailer);
  approve = true;
  expect(again.failed).toBe(0);
  expect(again.charged).toBe(0);
  expect(charges.length).toBe(before);
  await quiet();
});

test("a subscription opted out raises its invoice and is not charged", async () => {
  const sub = await makeSubscription();
  const res = await app.request(
    `http://localhost/api/subscriptions/${sub.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ autoCollect: false }),
    },
  );
  expect(res.status).toBe(200);

  const invoice = await billed(sub.id, new Date());
  const before = charges.length;
  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.invoiced).toBe(1);
  expect(tally.charged).toBe(0);
  expect(charges.length).toBe(before);
  expect((await invoiceRow(invoice.id))?.status).toBe("open");

  // And back on: the default is collection, so the exception row is gone.
  const on = await app.request(`http://localhost/api/subscriptions/${sub.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ autoCollect: true }),
  });
  expect(on.status).toBe(200);
  expect(
    await db
      .select()
      .from(autopayOptOuts)
      .where(eq(autopayOptOuts.refId, sub.id)),
  ).toHaveLength(0);
  await quiet();
});

test("a plan opted out covers every subscription on it", async () => {
  const sub = await makeSubscription();
  const res = await app.request(
    `http://localhost/api/subscriptions/plans/${sub.planItemId}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ autoCollect: false }),
    },
  );
  expect(res.status).toBe(200);

  await billed(sub.id, new Date());
  const before = charges.length;
  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.invoiced).toBe(1);
  expect(charges.length).toBe(before);

  // The plans list says which way each plan collects.
  const plans = await app.request("http://localhost/api/subscriptions/plans", {
    headers,
  });
  const { plans: listed } = (await plans.json()) as {
    plans: { id: string; autoCollect: boolean }[];
  };
  expect(listed.find((p) => p.id === sub.planItemId)?.autoCollect).toBe(false);
  await quiet();
});

test("no card on file is said out loud, not discovered in silence", async () => {
  // A customer of their own, with no card saved.
  const [bare] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Cardless & Co",
      email: "accounts@cardless.test",
    })
    .returning();
  if (!bare) throw new Error("no contact");
  const sub = await makeSubscription(bare.id);
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: bare.id,
      number: `SUB-${crypto.randomUUID().slice(0, 8)}`,
      status: "open",
      issueDate: new Date(),
      dueDate: daysOn(30),
      subtotalCents: 2_500,
      totalCents: 2_500,
    })
    .returning();
  if (!invoice) throw new Error("no invoice");
  await postInvoiceIssued(orgId, { ...invoice, taxCents: 0 });
  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId: sub.id,
    periodStart: new Date(),
    periodEnd: daysOn(30),
    invoiceId: invoice.id,
  });

  // The sweep names it rather than skipping it.
  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.noCard).toBe(1);
  expect(tally.charged).toBe(0);

  // The screen can see it: a processor is connected, collection is on, and
  // no card is on file.
  const status = await app.request(
    "http://localhost/api/subscriptions/autopay",
    { headers },
  );
  const { processor } = (await status.json()) as {
    processor: { configured: boolean };
  };
  expect(processor.configured).toBe(true);
  const list = await app.request("http://localhost/api/subscriptions", {
    headers,
  });
  const { subscriptions: rows } = (await list.json()) as {
    subscriptions: {
      id: string;
      cardLast4: string | null;
      optedOut: boolean;
      planOptedOut: boolean;
    }[];
  };
  const row = rows.find((r) => r.id === sub.id);
  expect(row?.optedOut).toBe(false);
  expect(row?.cardLast4).toBeNull();

  // The invoice stands open with its pay link; the ordinary dunning cycle
  // will chase it after the quiet period, as the dunning tests prove.
  expect((await invoiceRow(invoice.id))?.status).toBe("open");
  await quiet();
});

test("the customer saves a card through their portal link, and that is the consent", async () => {
  await db.delete(cardsOnFile).where(eq(cardsOnFile.organizationId, orgId));
  const sub = await makeSubscription();

  // The business asks for a card; the answer carries the link either way.
  const ask = await app.request(
    `http://localhost/api/subscriptions/${sub.id}/request-card`,
    { method: "POST", headers },
  );
  expect(ask.status).toBe(200);
  const { url } = (await ask.json()) as { url: string };
  expect(url).toContain("/autopay");

  // The customer follows it and is sent to the processor's hosted page.
  const path = url.replace(process.env.SENTRELLO_BASE_URL ?? "", "");
  const go = await app.request(`http://localhost${path}`);
  expect(go.status).toBe(303);
  expect(go.headers.get("location")).toContain("processor.test/setup");

  // ...types the card into the processor's form, and comes back.
  const done = await app.request(
    `http://localhost${path}/done?session_id=cs_${suffix}_setup`,
  );
  expect(done.status).toBe(303);

  const [card] = await db
    .select()
    .from(cardsOnFile)
    .where(eq(cardsOnFile.contactId, contactId));
  expect(card?.methodRef).toBe(`pm_${suffix}`);
  expect(card?.last4).toBe("4242");
  expect(card?.mode).toBe("test");
  expect(card?.consentedAt).toBeInstanceOf(Date);

  // A session id that was not minted for this contact stores nothing.
  const [other] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Bystander", email: "b@x.test" })
    .returning();
  if (!other) throw new Error("no contact");
  const { ensurePortalToken } = await import("@sentrello/db/portal");
  const otherToken = await ensurePortalToken(other);
  const stolen = await app.request(
    `http://localhost/portal/${otherToken}/autopay/done?session_id=cs_${suffix}_setup`,
  );
  expect(stolen.status).toBe(303);
  expect(
    await db
      .select()
      .from(cardsOnFile)
      .where(eq(cardsOnFile.contactId, other.id)),
  ).toHaveLength(0);
  await quiet();
});

test("removing the card withdraws the consent, and collection says so", async () => {
  const sub = await makeSubscription();
  const res = await app.request(
    `http://localhost/api/subscriptions/${sub.id}/card`,
    { method: "DELETE", headers },
  );
  expect(res.status).toBe(200);
  expect(((await res.json()) as { removed: number }).removed).toBe(1);

  await billed(sub.id, new Date());
  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.noCard).toBe(1);
  expect(tally.charged).toBe(0);
  await quiet();
});

// ---------------------------------------------------------------------------
// Spending held credit, with the books shut
// ---------------------------------------------------------------------------

/** Shuts the books through a date, which is how a posting is made to throw. */
async function closeTheBooks(through: Date | null) {
  const values = { organizationId: orgId, closedThrough: through };
  await db
    .insert(schema.ledgerSettings)
    .values(values)
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: through },
    });
}

/**
 * The property a happy-path test cannot see.
 *
 * Spending somebody's credit writes a payment, a movement that takes it off
 * their balance, a new invoice status and the entry that tells the books.
 * Those were four commits with the posting last, so a refusal there spent the
 * customer's money into nothing: a smaller balance, a paid invoice, and a
 * liability still on the books that nothing would ever come back for.
 */
test("credit that cannot reach the books is not spent, and the next sweep spends it", async () => {
  await quiet();
  const [mine] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Cedar Pilates",
      email: "office@cedar.test",
    })
    .returning();
  if (!mine) throw new Error("no contact");

  const sub = await makeSubscription(mine.id);
  const invoice = await billed(sub.id, new Date(), 2_500, mine.id);
  await db.insert(schema.customerCredits).values({
    organizationId: orgId,
    contactId: mine.id,
    cents: 1_000,
    reason: "An overpayment, held",
  });

  // Closed after the invoice was issued, so what is refused is the credit's
  // own posting rather than the setting-up.
  await closeTheBooks(new Date());
  await expect(
    spendHeldCredit(
      orgId,
      {
        id: invoice.id,
        number: invoice.number,
        totalCents: 2_500,
        currency: "USD",
      },
      mine.id,
      new Date(),
    ),
  ).rejects.toThrow();

  expect(await creditBalanceFor(orgId, mine.id)).toBe(1_000);
  expect(
    await db
      .select({ id: schema.payments.id })
      .from(schema.payments)
      .where(eq(schema.payments.invoiceId, invoice.id)),
  ).toEqual([]);
  expect((await invoiceRow(invoice.id))?.status).toBe("open");

  // Open again: one sweep does the whole of it.
  await closeTheBooks(null);
  expect(
    await spendHeldCredit(
      orgId,
      {
        id: invoice.id,
        number: invoice.number,
        totalCents: 2_500,
        currency: "USD",
      },
      mine.id,
      new Date(),
    ),
  ).toBe(1_000);

  expect(await creditBalanceFor(orgId, mine.id)).toBe(0);
  const paid = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(paid).toHaveLength(1);
  expect(paid[0]?.method).toBe("credit");
  expect((await invoiceRow(invoice.id))?.status).toBe("partial");
  expect(
    await db
      .select({ id: schema.journalEntries.id })
      .from(schema.journalEntries)
      .where(
        and(
          eq(schema.journalEntries.organizationId, orgId),
          eq(schema.journalEntries.source, `payment:${paid[0]?.id}`),
        ),
      ),
  ).toHaveLength(1);
  expect(await trialBalance()).toBe(0);
});

/**
 * Two of the four queries that read a business table without naming the
 * business, proven from the outside.
 *
 * `chargeInvoice` read its prior attempts on `invoiceId` alone and
 * `balanceDueCents` read the payments on `invoiceId` alone. Both were right
 * every time they ran, because every caller had already resolved the invoice
 * under an organization — and both would answer for somebody else's row the
 * first time one did not. What that costs is not an information leak: it is
 * a renewal that is silently never collected, because a stranger's row says
 * the money already came in.
 *
 * So: a charge attempt and a payment belonging to another business, each
 * naming this business's invoice. Neither may be visible from here.
 */
test("another business's attempts and payments cannot cancel a collection", async () => {
  await quiet();
  const theirs = await makeOrganization(
    `other-org-${crypto.randomUUID().slice(0, 8)}`,
  );
  // `finally`, because a failing assertion that stranded the organization
  // would fail the leftovers gate as well, and the second failure is the
  // one nobody can read.
  try {
    await cardSaved();
    const sub = await makeSubscription();
    const invoice = await billed(sub.id, new Date());

    await db.insert(chargeAttempts).values({
      organizationId: theirs,
      profileId: sub.id,
      invoiceId: invoice.id,
      // Not the key this run claims — the unique slot is per invoice, and
      // the point here is the *read*, not the claim.
      attemptKey: "retry-1",
      state: "succeeded",
      amountCents: 2_500,
    });
    await db.insert(schema.payments).values({
      organizationId: theirs,
      invoiceId: invoice.id,
      amountCents: 2_500,
      method: "stripe",
    });

    const before = charges.length;
    const tally = await runAutopay(businessMorning(), mailer);
    // Charged, exactly as if the two foreign rows were not there — which, as
    // far as this organization is concerned, they are not.
    expect(tally.charged).toBe(1);
    expect(charges.length).toBe(before + 1);
    expect((await invoiceRow(invoice.id))?.status).toBe("paid");
    expect(await trialBalance()).toBe(0);
  } finally {
    await dropOrganization(theirs);
  }
});

/**
 * Ten sweeps reaching one customer's credit at once spend it once.
 *
 * "The money itself is the guard" holds for a sweep run after another: the
 * second reads a smaller balance. Run beside it, both read the same balance
 * before either has written, and a credit of 10.00 paid 25.00 of an invoice.
 */
test("ten spends of one customer's credit at once spend it once", async () => {
  await quiet();
  const [mine] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Larch Rowing",
      email: "x@larch.test",
    })
    .returning();
  if (!mine) throw new Error("no contact");
  const sub = await makeSubscription(mine.id);
  const invoice = await billed(sub.id, new Date(), 2_500, mine.id);
  await db.insert(schema.customerCredits).values({
    organizationId: orgId,
    contactId: mine.id,
    cents: 1_000,
    reason: "An overpayment, held",
  });

  const spent = await Promise.all(
    Array.from({ length: 10 }, () =>
      spendHeldCredit(
        orgId,
        {
          id: invoice.id,
          number: invoice.number,
          totalCents: 2_500,
          currency: "USD",
        },
        mine.id,
        new Date(),
      ),
    ),
  );
  expect(spent.reduce((a, b) => a + b, 0)).toBe(1_000);
  expect(await creditBalanceFor(orgId, mine.id)).toBe(0);
  const paid = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(paid).toHaveLength(1);
  expect(await trialBalance()).toBe(0);
}, 30_000);

/**
 * A 500 is not a decline.
 *
 * The processor answers 500 when its own request may or may not have
 * completed, and here it did: the card was charged and the answer was lost.
 * Written down as a failure, that opened the dunning cycle, and the cycle's
 * first retry asks under a key of its own — so a customer the processor had
 * already charged was charged again the next day.
 */
test("a charge the processor answered with a 500 is never charged again", async () => {
  await quiet();
  const sub = await makeSubscription();
  const invoice = await billed(sub.id, new Date());
  await cardSaved();

  const before = charges.length;
  answerFailsAfterCharging = true;
  try {
    const tally = await runAutopay(businessMorning(), mailer);
    expect(tally.failed).toBe(0);
  } finally {
    answerFailsAfterCharging = false;
  }
  expect(charges.length).toBe(before + 1);

  // Not a decline, so nothing to chase and nothing to retry.
  expect(await cycleFor(sub.id)).toBeUndefined();
  const [attempt] = await db
    .select()
    .from(chargeAttempts)
    .where(eq(chargeAttempts.invoiceId, invoice.id));
  expect(attempt?.state).toBe("charging");

  // Every later round, a week of them, asks no second charge.
  for (let day = 1; day <= 7; day += 1) {
    await runDunning(daysOn(day, businessMorning()), mailer);
    await runAutopay(daysOn(day, businessMorning()), mailer);
  }
  expect(charges.length).toBe(before + 1);
  await quiet();
});

/**
 * The flip to `succeeded` committed on its own.
 *
 * Everything after it — the payment, the invoice's status, the entry — ran
 * on separate statements, and any of them throwing left the money taken and
 * the attempt saying so. Every later pass then stepped aside on "a charge
 * already succeeded", and the books never heard about the money. Closed
 * books are the throw here; a dropped connection is the same shape.
 */
test("a settlement that fails part-way is finished by the next pass", async () => {
  await quiet();
  const sub = await makeSubscription();
  const invoice = await billed(sub.id, new Date());
  await cardSaved();

  const before = charges.length;
  await closeTheBooks(new Date());
  await expect(runAutopay(businessMorning(), mailer)).rejects.toThrow();
  await closeTheBooks(null);
  expect(charges.length).toBe(before + 1);

  const tally = await runAutopay(businessMorning(), mailer);
  expect(tally.charged).toBe(1);
  // Settled by asking about the first intent, not by charging again.
  expect(charges.length).toBe(before + 1);

  const paid = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(paid).toHaveLength(1);
  expect(
    await db
      .select({ id: schema.journalEntries.id })
      .from(schema.journalEntries)
      .where(
        and(
          eq(schema.journalEntries.organizationId, orgId),
          eq(schema.journalEntries.source, `payment:${paid[0]?.id}`),
        ),
      ),
  ).toHaveLength(1);
  expect((await invoiceRow(invoice.id))?.status).toBe("paid");
  expect(await trialBalance()).toBe(0);
  await quiet();
});

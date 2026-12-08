import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, schema } from "@sentrello/db";
import { creditBalanceFor } from "@sentrello/db/customer-credit";
import { daysLate } from "@sentrello/db/day";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import type { SentrelloEnv } from "@sentrello/module-sdk";
import { resetRateLimits } from "@sentrello/module-sdk";
import { and, eq, gt, inArray } from "drizzle-orm";
import { Hono } from "hono";
import invoicing from "./index";

const suffix = crypto.randomUUID().slice(0, 8);
const email = `invoicing-${suffix}@example.test`;
const app = new Hono<SentrelloEnv>();

let orgId: string;
let headers: Headers;
let contactId: string;

/**
 * The other businesses whose rows these tests plant and then fail to reach.
 *
 * Each was a bare string until 2026-09-27: the row went in, the route
 * refused it, and nothing owned the row afterwards. `organization_id` now
 * carries a foreign key, so a second business has to be a second business —
 * which is what these tests were claiming all along.
 */
const strangers = [
  `other-org-${suffix}`,
  `org_other_${suffix}`,
  `other-${suffix}`,
  `someone-else-${suffix}`,
  `intruder-target-${suffix}`,
];

/**
 * Sending refuses outright when no mail server is connected, so these tests
 * run as an instance that has one: the key makes `mailConfigured()` true, and
 * the fetch stub answers for the provider so nothing leaves the machine.
 */
const savedMail = { resend: process.env.RESEND_API_KEY };
const realFetch = globalThis.fetch;
/** What the stubbed provider was handed, newest last. */
const mailed: { subject: string; html: string }[] = [];

beforeAll(async () => {
  process.env.RESEND_API_KEY = "re_test_never_sent";
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith("https://api.resend.com/")) {
      mailed.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ id: "stubbed" }), { status: 200 });
    }
    // Anything this stub does not know about is a test reaching the real
    // internet, and the way that reports itself is `ECONNREFUSED` from
    // inside Bun's http client — a stack with no test name in it, which
    // cost an afternoon being read as an intermittent fault. Say what
    // happened instead.
    throw new Error(
      `a test asked the real network for ${url}; stub it, or stop asking`,
    );
  }) as typeof fetch;

  invoicing.register({
    app,
    registerNav: () => {},
    registerPermission: () => {},
    registerSummary: () => {},
    registerWidget: () => {},
    registerAccountSection: () => {},
    registerSearch: () => {},
    registerPersonalData: () => {},
    registerOnboarding: () => {},
    registerCrawlable: () => {},
    provide: () => {},
    registerJob: () => {},
  });
  // The host's answer to a refusal that names its status, as registerForTest
  // gives every other module's tests: a field refused by name is a 400.
  app.onError((err, c) => {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      return c.json({ error: err.message }, status as 400);
    }
    return c.text("Internal Server Error", 500);
  });

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Invoicing ${suffix}`, slug: `invoicing-${suffix}` },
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
    .values({ organizationId: orgId, name: "Acme Ltd", email: "ap@acme.test" })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  contactId = contact.id;

  for (const stranger of strangers) await makeOrganization(stranger);
});

afterAll(async () => {
  process.env.RESEND_API_KEY = savedMail.resend;
  globalThis.fetch = realFetch;

  await dropOrganization(...strangers);

  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  const entryIds = entries.map((e) => e.id);
  if (entryIds.length > 0) {
    await db
      .delete(schema.journalLines)
      .where(inArray(schema.journalLines.entryId, entryIds));
  }
  const invoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  const invoiceIds = invoices.map((i) => i.id);
  if (invoiceIds.length > 0) {
    await db
      .delete(schema.invoiceLines)
      .where(inArray(schema.invoiceLines.invoiceId, invoiceIds));
  }
  for (const [table, column] of [
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.payments, schema.payments.organizationId],
    [schema.recurringProfiles, schema.recurringProfiles.organizationId],
    // Plans are catalogue items, and the plan tests make one each. Without
    // this they pile up in the shared test database, run after run.
    [schema.billableItems, schema.billableItems.organizationId],
    [schema.taxDefinitions, schema.taxDefinitions.organizationId],
    [schema.documentTemplates, schema.documentTemplates.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.contacts, schema.contacts.organizationId],
    [schema.documentCounters, schema.documentCounters.organizationId],
    [schema.customerCredits, schema.customerCredits.organizationId],
    [schema.invoicingSettings, schema.invoicingSettings.organizationId],
    [schema.ledgerSettings, schema.ledgerSettings.organizationId],
    [schema.exchangeRates, schema.exchangeRates.organizationId],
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

async function createInvoice(lines: unknown[], dueDate?: string) {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, currency: "USD", dueDate, lines }),
  });
  return {
    res,
    body: (await res.json()) as {
      invoice: typeof schema.invoices.$inferSelect;
    },
  };
}

test("creating an invoice stores subtotal, tax and total in integer cents", async () => {
  const { res, body } = await createInvoice([
    { description: "Consulting", quantity: 2, unitPrice: 5000, taxRateBp: 875 },
    { description: "Hosting", quantity: 1, unitPrice: 2500, taxRateBp: 0 },
  ]);
  expect(res.status).toBe(201);
  expect(body.invoice.subtotalCents).toBe(12500);
  expect(body.invoice.taxCents).toBe(875);
  expect(body.invoice.totalCents).toBe(13375);
  expect(body.invoice.status).toBe("open");
  expect(body.invoice.number).toMatch(/^INV-\d{4}$/);
  expect(body.invoice.organizationId).toBe(orgId);
});

test("invoice numbers are sequential per organization", async () => {
  const first = await createInvoice([
    { description: "A", quantity: 1, unitPrice: 100, taxRateBp: 0 },
  ]);
  const second = await createInvoice([
    { description: "B", quantity: 1, unitPrice: 100, taxRateBp: 0 },
  ]);
  const n = (s: string) => Number(s.split("-")[1]);
  expect(n(second.body.invoice.number)).toBe(n(first.body.invoice.number) + 1);
});

test("issuing an invoice posts a balanced ledger entry", async () => {
  const { body } = await createInvoice([
    { description: "Work", quantity: 1, unitPrice: 10000, taxRateBp: 1000 },
  ]);

  const [entry] = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `invoice:${body.invoice.id}`));
  expect(entry).toBeDefined();
  if (!entry) return;

  const lines = await db
    .select()
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, entry.id));
  const debits = lines.reduce((s, l) => s + l.debitCents, 0);
  const credits = lines.reduce((s, l) => s + l.creditCents, 0);
  expect(debits).toBe(11000);
  expect(credits).toBe(11000);
});

test("a partial payment sets status partial and posts Dr Cash / Cr AR", async () => {
  const { body } = await createInvoice([
    { description: "Retainer", quantity: 1, unitPrice: 10000, taxRateBp: 0 },
  ]);

  const res = await app.request(
    `http://localhost/api/invoices/${body.invoice.id}/payments`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 2500 }) },
  );
  expect(res.status).toBe(201);
  const paid = (await res.json()) as { status: string; balanceDue: number };
  expect(paid.status).toBe("partial");
  expect(paid.balanceDue).toBe(7500);

  const [stored] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, body.invoice.id));
  expect(stored?.status).toBe("partial");

  const [entry] = await db
    .select()
    .from(schema.journalEntries)
    .where(
      eq(schema.journalEntries.memo, `Payment for ${body.invoice.number}`),
    );
  expect(entry).toBeDefined();
  if (!entry) return;
  const lines = await db
    .select()
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, entry.id));
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(2500);
  expect(lines.reduce((s, l) => s + l.creditCents, 0)).toBe(2500);
});

test("paying the remainder marks the invoice paid", async () => {
  const { body } = await createInvoice([
    { description: "Deposit", quantity: 1, unitPrice: 4000, taxRateBp: 0 },
  ]);
  const pay = (amountCents: number) =>
    app.request(`http://localhost/api/invoices/${body.invoice.id}/payments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ amountCents }),
    });

  await pay(1000);
  const res = await pay(3000);
  const paid = (await res.json()) as { status: string; balanceDue: number };
  expect(paid.status).toBe("paid");
  expect(paid.balanceDue).toBe(0);
});

test("a foreign invoice paid in parts leaves nothing on Receivables", async () => {
  // €100.01 at 1.500001 is $150.02. Paid €0.01, €0.01 and €99.99, each
  // converted on its own came to $0.02 + $0.02 + $149.99 = $150.03.
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "EUR",
    rateMicro: 1_500_001,
    asOf: new Date(Date.now() - 24 * 60 * 60 * 1000),
  });
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "EUR",
      lines: [{ description: "Survey", quantity: 1, unitPrice: 10_001 }],
    }),
  });
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as {
    invoice: typeof schema.invoices.$inferSelect;
  };
  expect(invoice.rateMicro).toBe(1_500_001);

  let last = { status: "", balanceDue: -1 };
  for (const amountCents of [1, 1, 9_999]) {
    const paid = await app.request(
      `http://localhost/api/invoices/${invoice.id}/payments`,
      { method: "POST", headers, body: JSON.stringify({ amountCents }) },
    );
    expect(paid.status).toBe(201);
    last = (await paid.json()) as typeof last;
  }
  expect(last).toMatchObject({ status: "paid", balanceDue: 0 });

  const payments = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  const sources = [
    `invoice:${invoice.id}`,
    ...payments.map((p) => `payment:${p.id}`),
  ];
  const ar = await ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable);
  const moved = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        inArray(schema.journalEntries.source, sources),
        eq(schema.journalLines.accountId, ar),
      ),
    );
  expect(moved.reduce((n, l) => n + l.debitCents, 0)).toBe(15_002);
  expect(moved.reduce((n, l) => n + l.creditCents, 0)).toBe(15_002);
});

test("a non-integer or negative payment is rejected", async () => {
  const { body } = await createInvoice([
    { description: "X", quantity: 1, unitPrice: 1000, taxRateBp: 0 },
  ]);
  for (const amountCents of [12.5, 0, -100]) {
    const res = await app.request(
      `http://localhost/api/invoices/${body.invoice.id}/payments`,
      { method: "POST", headers, body: JSON.stringify({ amountCents }) },
    );
    expect(res.status).toBe(400);
  }
});

/**
 * The payment's fields were taken out of the body by destructuring, under
 * names nothing checked. `{}` for the method chose the Cash account on the way
 * to the insert, and `{}` for the early-payment discount was a quiet no.
 */
test("a payment's method, reference, date or discount of the wrong type is refused", async () => {
  const { body } = await createInvoice([
    { description: "Shapes", quantity: 1, unitPrice: 1000, taxRateBp: 0 },
  ]);
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ method: {} }, "method"],
    [{ gatewayRef: ["ref"] }, "gatewayRef"],
    [{ receivedAt: ["2026-01-01"] }, "receivedAt"],
    [{ applyEarlyDiscount: "yes" }, "applyEarlyDiscount"],
  ];
  for (const [extra, field] of cases) {
    const res = await app.request(
      `http://localhost/api/invoices/${body.invoice.id}/payments`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ amountCents: 500, ...extra }),
      },
    );
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const payments = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, body.invoice.id));
  expect(payments).toHaveLength(0);
});

test("an overpayment is refused by default, with a useful message, and nothing is recorded", async () => {
  const { body } = await createInvoice([
    { description: "Design work", quantity: 1, unitPrice: 5000, taxRateBp: 0 },
  ]);
  const res = await app.request(
    `http://localhost/api/invoices/${body.invoice.id}/payments`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 7500 }) },
  );
  expect(res.status).toBe(400);
  const err = (await res.json()) as { error: string };
  expect(err.error).toContain("exceeds what is owed");

  // Refused means refused: no payment row, no journal entry, and the
  // invoice's own status untouched — receivable never dipped below zero
  // because nothing was posted against it at all.
  const payments = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, body.invoice.id));
  expect(payments).toHaveLength(0);
  const [stored] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, body.invoice.id));
  expect(stored?.status).toBe("open");
});

test("an overpayment becomes a customer credit when the policy says so, posting a balanced entry with the credit as a liability", async () => {
  const [customer] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Overpaying Customer",
      email: "over@acme.test",
    })
    .returning();
  if (!customer) throw new Error("could not create test contact");

  const set = await app.request("http://localhost/api/invoicing/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ overpaymentPolicy: "credit" }),
  });
  expect(set.status).toBe(200);

  const invRes = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId: customer.id,
      currency: "USD",
      lines: [
        {
          description: "Consulting",
          quantity: 1,
          unitPrice: 10000,
          taxRateBp: 0,
        },
      ],
    }),
  });
  const invoice = (
    (await invRes.json()) as { invoice: { id: string; number: string } }
  ).invoice;

  const res = await app.request(
    `http://localhost/api/invoices/${invoice.id}/payments`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 15000 }) },
  );
  expect(res.status).toBe(201);
  const paid = (await res.json()) as {
    status: string;
    balanceDue: number;
    creditGrantedCents: number;
  };
  expect(paid.status).toBe("paid");
  // Receivable cleared exactly, never dipping negative: the balance due
  // lands on zero, not −5000.
  expect(paid.balanceDue).toBe(0);
  expect(paid.creditGrantedCents).toBe(5000);

  // Only what actually settled the invoice was recorded against it.
  const [payment] = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(payment?.amountCents).toBe(10000);

  const [entry] = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `payment:${payment?.id}`));
  expect(entry).toBeDefined();
  if (!entry) return;
  const lines = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
      code: schema.accounts.code,
      type: schema.accounts.type,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(eq(schema.journalLines.entryId, entry.id));
  const debits = lines.reduce((s, l) => s + l.debitCents, 0);
  const credits = lines.reduce((s, l) => s + l.creditCents, 0);
  expect(debits).toBe(credits);
  expect(debits).toBe(15000);

  const liabilityLine = lines.find((l) => l.code === "2300");
  expect(liabilityLine?.type).toBe("liability");
  expect(liabilityLine?.creditCents).toBe(5000);

  expect(await creditBalanceFor(orgId, customer.id)).toBe(5000);

  // A later invoice offers the credit rather than spending it on its own —
  // raising one must not have touched the balance just granted.
  const laterRes = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId: customer.id,
      currency: "USD",
      lines: [
        {
          description: "Follow-up work",
          quantity: 1,
          unitPrice: 3000,
          taxRateBp: 0,
        },
      ],
    }),
  });
  const later = (
    (await laterRes.json()) as { invoice: { id: string; number: string } }
  ).invoice;
  const detailRes = await app.request(
    `http://localhost/api/invoices/${later.id}`,
    { headers },
  );
  const detail = (await detailRes.json()) as {
    balanceDue: number;
    availableCreditCents: number;
  };
  expect(detail.balanceDue).toBe(3000);
  expect(detail.availableCreditCents).toBe(5000);

  const applyRes = await app.request(
    `http://localhost/api/invoices/${later.id}/apply-credit`,
    { method: "POST", headers },
  );
  expect(applyRes.status).toBe(200);
  const applied = (await applyRes.json()) as {
    status: string;
    balanceDue: number;
    appliedCents: number;
  };
  expect(applied.appliedCents).toBe(3000);
  expect(applied.status).toBe("paid");
  expect(applied.balanceDue).toBe(0);
  expect(await creditBalanceFor(orgId, customer.id)).toBe(2000);

  await app.request("http://localhost/api/invoicing/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ overpaymentPolicy: "refuse" }),
  });
  await db.delete(schema.contacts).where(eq(schema.contacts.id, customer.id));
});

/**
 * A void invoice is owed nothing, so a customer's credit is not spent on it.
 *
 * The payments route refused a void and the credit route did not: it worked
 * the balance out from the total, drew the customer's credit down and
 * cleared a receivable the void had already reversed — the credit gone, and
 * Receivable below zero, on an invoice that says nobody owes it anything.
 */
test("held credit is not spent on a void invoice", async () => {
  const [customer] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Credit Holder" })
    .returning();
  if (!customer) throw new Error("could not create test contact");
  const raise = async (unitPrice: number) =>
    (
      (await (
        await app.request("http://localhost/api/invoices", {
          method: "POST",
          headers,
          body: JSON.stringify({
            contactId: customer.id,
            currency: "USD",
            lines: [{ description: "Work", quantity: 1, unitPrice }],
          }),
        })
      ).json()) as { invoice: { id: string } }
    ).invoice;

  await app.request("http://localhost/api/invoicing/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ overpaymentPolicy: "credit" }),
  });
  const overpaid = await raise(1000);
  await app.request(`http://localhost/api/invoices/${overpaid.id}/payments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ amountCents: 3000 }),
  });
  await app.request("http://localhost/api/invoicing/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ overpaymentPolicy: "refuse" }),
  });
  expect(await creditBalanceFor(orgId, customer.id)).toBe(2000);

  const voided = await raise(1500);
  const voidRes = await app.request(
    `http://localhost/api/invoices/${voided.id}/void`,
    { method: "POST", headers },
  );
  expect(voidRes.status).toBe(200);

  const res = await app.request(
    `http://localhost/api/invoices/${voided.id}/apply-credit`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(409);
  expect(await creditBalanceFor(orgId, customer.id)).toBe(2000);
  const payments = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, voided.id));
  expect(payments).toHaveLength(0);
});

/**
 * An id that cannot be an id is a 404, not a 500.
 *
 * Postgres answers a malformed uuid with an error rather than an empty
 * result, so `/invoicing/new` typed into the address bar — or any stale link
 * with a word where an id should be — came back 500 and the screen drew its
 * error boundary: "something went wrong". A person who mistyped an address
 * was being told the software had broken.
 *
 * The CRM's records already refused it. Invoices and quotes did not, and
 * they are the two a customer's own link points at.
 */
for (const [what, path] of [
  ["an invoice", "/api/invoices"],
  ["a quote", "/api/quotes"],
] as const) {
  test(`${what} asked for by a word rather than an id is a 404`, async () => {
    for (const id of ["new", "not-a-uuid", "1", "%20"]) {
      const res = await app.request(`http://localhost${path}/${id}`, {
        headers,
      });
      expect(res.status, `${path}/${id} answered ${res.status}`).toBe(404);
    }

    // And a well-formed id that is simply not there is still a 404, which is
    // the behaviour this must not have changed.
    const absent = await app.request(
      `http://localhost${path}/00000000-0000-0000-0000-000000000000`,
      { headers },
    );
    expect(absent.status).toBe(404);
  });
}

test("paying an invoice from another organization is a 404, not a leak", async () => {
  const [foreign] = await db
    .insert(schema.invoices)
    .values({
      organizationId: `other-org-${suffix}`,
      number: "INV-9999",
      status: "open",
      totalCents: 5000,
    })
    .returning();
  if (!foreign) throw new Error("could not create foreign invoice");

  const res = await app.request(
    `http://localhost/api/invoices/${foreign.id}/payments`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 100 }) },
  );
  expect(res.status).toBe(404);

  await db.delete(schema.invoices).where(eq(schema.invoices.id, foreign.id));
});

test("a customer's portal link shows their invoices and nobody else's", async () => {
  // The people being invoiced have no account: the link is the credential.
  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  expect(minted.status).toBe(200);
  const { url } = (await minted.json()) as { url: string };
  const path = new URL(url).pathname;
  expect(path).toMatch(/^\/portal\/[\w-]{43}$/);

  const [other] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Somebody Else",
      email: `other-${suffix}@example.test`,
    })
    .returning();
  await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId: other?.id,
      currency: "USD",
      lines: [
        {
          description: "Not yours",
          quantity: 1,
          unitPrice: 99900,
          taxRateBp: 0,
        },
      ],
    }),
  });

  const page = await app.request(`http://localhost${path}`);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  const body = await page.text();
  expect(body).toContain("Acme Ltd");
  expect(body).not.toContain("Somebody Else");
  expect(body).not.toContain("$999.00");
});

/**
 * The unified account page is one hop from the invoice portal, reached with
 * the same credential rather than a second one. The token in the href is the
 * literal token this page was opened with, so it can only ever point back at
 * this same contact — the account module's own tests cover what that token
 * resolves to and that it never leaks across organizations.
 */
test("the portal offers this same customer's account, not a stray token", async () => {
  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const { url } = (await minted.json()) as { url: string };
  const path = new URL(url).pathname;
  const token = path.split("/").pop();

  const page = await app.request(`http://localhost${path}`);
  const html = await page.text();
  expect(html).toContain(`href="/account/${token}"`);
  expect(html).toContain("See everything you have with us");
});

test("a guessed portal link is a 404, and rotating revokes the old one", async () => {
  const first = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const oldPath = new URL(((await first.json()) as { url: string }).url)
    .pathname;

  const guess = await app.request(`http://localhost/portal/${"z".repeat(43)}`);
  expect(guess.status).toBe(404);
  expect((await app.request("http://localhost/portal/short")).status).toBe(404);

  const rotated = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link?rotate=1`,
    { method: "POST", headers },
  );
  const newPath = new URL(((await rotated.json()) as { url: string }).url)
    .pathname;

  expect(newPath).not.toBe(oldPath);
  expect((await app.request(`http://localhost${oldPath}`)).status).toBe(404);
  expect((await app.request(`http://localhost${newPath}`)).status).toBe(200);
});

test("sending the link needs somewhere to send it", async () => {
  const [noEmail] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "No address" })
    .returning();

  const res = await app.request(
    `http://localhost/api/contacts/${noEmail?.id}/portal-link?send=1`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(400);

  // the link still exists — the business can copy it by hand
  const copied = await app.request(
    `http://localhost/api/contacts/${noEmail?.id}/portal-link`,
    { method: "POST", headers },
  );
  expect(copied.status).toBe(200);
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.id, noEmail?.id ?? ""));
});

/** A quote the business has sent, ready for an answer. */
async function sentQuote(forContactId: string, totalCents = 45000) {
  const res = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId: forContactId,
      currency: "USD",
      lines: [
        {
          description: "Fitted shelving",
          quantity: 1,
          unitPrice: totalCents,
          taxRateBp: 0,
        },
      ],
    }),
  });
  const { quote } = (await res.json()) as { quote: { id: string } };
  await db
    .update(schema.quotes)
    .set({ status: "sent" })
    .where(eq(schema.quotes.id, quote.id));
  return quote.id;
}

const ledgerFor = async (source: string) => {
  const [entry] = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, source));
  if (!entry) return [];
  return db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, entry.id));
};

/**
 * A payment lands where the money is.
 *
 * Every one debited Cash, whatever the method: a card, a transfer, a cheque.
 * Cash then never matched the drawer, and the bank never matched its statement.
 */
test("a payment is debited to cash, the bank or in transit by how it was paid", async () => {
  const landed: Record<string, string> = {};
  for (const method of ["cash", "manual", "cheque", "card"]) {
    const { body } = await createInvoice([
      { description: method, quantity: 1, unitPrice: 1000, taxRateBp: 0 },
    ]);
    const res = await app.request(
      `http://localhost/api/invoices/${body.invoice.id}/payments`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ amountCents: 1000, method }),
      },
    );
    expect(res.status).toBe(201);
    const [debited] = await db
      .select({ code: schema.accounts.code })
      .from(schema.journalLines)
      .innerJoin(
        schema.journalEntries,
        eq(schema.journalEntries.id, schema.journalLines.entryId),
      )
      .innerJoin(
        schema.accounts,
        eq(schema.accounts.id, schema.journalLines.accountId),
      )
      .where(
        and(
          // This business's: every test org has an INV-0001, and an unscoped
          // memo match read whichever came back first.
          eq(schema.journalEntries.organizationId, body.invoice.organizationId),
          eq(schema.journalEntries.memo, `Payment for ${body.invoice.number}`),
          gt(schema.journalLines.debitCents, 0),
        ),
      );
    landed[method] = debited?.code ?? "";
  }
  expect(landed).toEqual({
    cash: "1000",
    manual: "1010",
    cheque: "1010",
    card: "1080",
  });
});

test("one invoice comes back with its lines, payments and true balance", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Fitting",
          quantity: 2,
          unitPrice: 5000,
          taxRateBp: 875,
        },
        {
          description: "Materials",
          quantity: 1,
          unitPrice: 2500,
          taxRateBp: 0,
        },
      ],
    }),
  });
  const { invoice } = (await created.json()) as { invoice: { id: string } };

  await app.request(`http://localhost/api/invoices/${invoice.id}/payments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ amountCents: 5000, method: "bank" }),
  });

  const res = await app.request(`http://localhost/api/invoices/${invoice.id}`, {
    headers,
  });
  expect(res.status).toBe(200);
  const detail = (await res.json()) as {
    lines: unknown[];
    payments: unknown[];
    paidCents: number;
    balanceDue: number;
    computedStatus: string;
    invoice: { totalCents: number };
  };

  expect(detail.lines).toHaveLength(2);
  expect(detail.payments).toHaveLength(1);
  expect(detail.paidCents).toBe(5000);
  // 2×50.00 at 8.75% = 108.75, plus 25.00 = 133.75, less 50.00 paid
  expect(detail.invoice.totalCents).toBe(13375);
  expect(detail.balanceDue).toBe(8375);
  expect(detail.computedStatus).toBe("partial");
});

test("another organization's invoice is a 404, not a detail page", async () => {
  const [foreign] = await db
    .insert(schema.invoices)
    .values({
      organizationId: `org_other_${suffix}`,
      number: `INV-PRIVATE-${suffix}`,
      status: "open",
      currency: "USD",
      subtotalCents: 5000,
      taxCents: 0,
      totalCents: 5000,
    })
    .returning();

  const res = await app.request(
    `http://localhost/api/invoices/${foreign?.id}`,
    {
      headers,
    },
  );
  expect(res.status).toBe(404);
  await db
    .delete(schema.invoices)
    .where(eq(schema.invoices.id, foreign?.id ?? ""));
});

test("sending an invoice records it on the timeline and links the portal", async () => {
  // The template existed and nothing called it: a business could raise an
  // invoice and had no way to deliver it.
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Sent work",
          quantity: 1,
          unitPrice: 15000,
          taxRateBp: 0,
        },
      ],
    }),
  });
  const { invoice } = (await created.json()) as {
    invoice: { id: string; number: string };
  };

  const res = await app.request(
    `http://localhost/api/invoices/${invoice.id}/send`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { sent: boolean; to: string };
  expect(body.sent).toBe(true);

  // sending mints the customer's portal token if they had none
  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contactId));
  expect(contact?.portalToken).toBeTruthy();

  /*
   * And it has a page to read. The email says "View and pay this invoice"
   * and opens the customer's page, which had the number and what is owed;
   * the business's own screen said "No link sent" of an invoice it had just
   * emailed, because nothing published it.
   */
  const [sent] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(sent?.published).toBe(true);
  expect(sent?.shareToken).toBeTruthy();
  const page = await app.request(
    `http://localhost/share/invoice/${sent?.shareToken}`,
  );
  expect(page.status).toBe(200);
  const read = await page.text();
  expect(read).toContain(invoice.number);
  expect(read).toContain("Sent work");
  const portal = await app.request(
    `http://localhost/portal/${contact?.portalToken}`,
  );
  expect(await portal.text()).toContain(
    `<a href="/share/invoice/${sent?.shareToken}">${invoice.number}</a>`,
  );

  // Sent a second time, it keeps the address it was first sent with.
  await app.request(`http://localhost/api/invoices/${invoice.id}/send`, {
    method: "POST",
    headers,
  });
  const [again] = await db
    .select({ shareToken: schema.invoices.shareToken })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(again?.shareToken).toBe(sent?.shareToken ?? null);

  // Taken down, the number on the customer's page is plain text again.
  await app.request(`http://localhost/api/invoices/${invoice.id}/unshare`, {
    method: "POST",
    headers,
  });
  const after = await (
    await app.request(`http://localhost/portal/${contact?.portalToken}`)
  ).text();
  expect(after).toContain(`<td>${invoice.number}</td>`);
  expect(after).not.toContain("/share/invoice/");

  const timeline = await db
    .select()
    .from(schema.activities)
    .where(eq(schema.activities.contactId, contactId));
  expect(
    timeline.some((a) => a.body?.includes(`Sent invoice ${invoice.number}`)),
  ).toBe(true);
});

/**
 * Sent again after a part payment, it asked for the whole total: a customer
 * who had paid sixty of a hundred was told a hundred was due. And a void
 * invoice went out as though it were owed.
 */
test("a part-paid invoice asks for what is left, and a void one is not sent", async () => {
  const { body } = await createInvoice([
    { description: "Part paid", quantity: 1, unitPrice: 10000, taxRateBp: 0 },
  ]);
  const id = body.invoice.id;
  await app.request(`http://localhost/api/invoices/${id}/payments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ amountCents: 6000 }),
  });

  const res = await app.request(`http://localhost/api/invoices/${id}/send`, {
    method: "POST",
    headers,
  });
  expect(res.status).toBe(200);
  const html = mailed.at(-1)?.html ?? "";
  expect(html).toContain("Amount due: <strong>$40.00</strong>");
  expect(html).toContain("Total: $100.00");

  await db
    .update(schema.invoices)
    .set({ status: "void" })
    .where(eq(schema.invoices.id, id));
  const voided = await app.request(`http://localhost/api/invoices/${id}/send`, {
    method: "POST",
    headers,
  });
  expect(voided.status).toBe(409);

  /*
   * Nor a draft. The email says "View and pay this invoice" and opens a page
   * that does not list a draft: the customer was asked to pay for something
   * in nobody's books. Nothing is mailed and its page stays down.
   */
  await db
    .update(schema.invoices)
    .set({ status: "draft", published: false })
    .where(eq(schema.invoices.id, id));
  const before = mailed.length;
  const draft = await app.request(`http://localhost/api/invoices/${id}/send`, {
    method: "POST",
    headers,
  });
  expect(draft.status).toBe(409);
  expect(((await draft.json()) as { error: string }).error).toContain(
    "Issue it first",
  );
  expect(mailed.length).toBe(before);
  const [unsent] = await db
    .select({ published: schema.invoices.published })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, id));
  expect(unsent?.published).toBe(false);
});

/**
 * Credited in full and sent again, the email said "Paid in full, nothing more
 * is due" and then "View and pay this invoice". Nobody paid, and there is
 * nothing to pay.
 */
test("an invoice with nothing due is sent as a record, not as a request", async () => {
  const credited = await createInvoice([
    { description: "Credited", quantity: 1, unitPrice: 10000, taxRateBp: 0 },
  ]);
  await app.request(
    `http://localhost/api/invoices/${credited.body.invoice.id}/credit`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  const sent = await app.request(
    `http://localhost/api/invoices/${credited.body.invoice.id}/send`,
    { method: "POST", headers },
  );
  expect(sent.status).toBe(200);
  let html = mailed.at(-1)?.html ?? "";
  expect(html).toContain("<strong>Credited in full</strong>, nothing is due.");
  expect(html).not.toContain("Paid in full");
  expect(html).toContain(">View this invoice</a>");
  expect(html).not.toContain("View and pay");

  const paid = await createInvoice([
    { description: "Paid", quantity: 1, unitPrice: 10000, taxRateBp: 0 },
  ]);
  await app.request(
    `http://localhost/api/invoices/${paid.body.invoice.id}/payments`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 10000 }) },
  );
  await app.request(
    `http://localhost/api/invoices/${paid.body.invoice.id}/send`,
    { method: "POST", headers },
  );
  html = mailed.at(-1)?.html ?? "";
  expect(html).toContain("<strong>Paid in full</strong>");
  expect(html).toContain(">View this invoice</a>");
  expect(html).not.toContain("View and pay");
});

test("an invoice with no customer, or a customer with no address, cannot be sent", async () => {
  const [orphan] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      number: `INV-ORPHAN-${suffix}`,
      status: "open",
      currency: "USD",
      subtotalCents: 1000,
      taxCents: 0,
      totalCents: 1000,
    })
    .returning();
  expect(
    (
      await app.request(`http://localhost/api/invoices/${orphan?.id}/send`, {
        method: "POST",
        headers,
      })
    ).status,
  ).toBe(400);

  const [silent] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "No address" })
    .returning();
  const [theirs] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: silent?.id,
      number: `INV-SILENT-${suffix}`,
      status: "open",
      currency: "USD",
      subtotalCents: 1000,
      taxCents: 0,
      totalCents: 1000,
    })
    .returning();
  expect(
    (
      await app.request(`http://localhost/api/invoices/${theirs?.id}/send`, {
        method: "POST",
        headers,
      })
    ).status,
  ).toBe(400);
});

test("sending another organization's invoice is a 404", async () => {
  const [foreign] = await db
    .insert(schema.invoices)
    .values({
      organizationId: `org_other_${suffix}`,
      number: `INV-FOREIGN-${suffix}`,
      status: "open",
      currency: "USD",
      subtotalCents: 1000,
      taxCents: 0,
      totalCents: 1000,
    })
    .returning();

  const res = await app.request(
    `http://localhost/api/invoices/${foreign?.id}/send`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(404);
  await db
    .delete(schema.invoices)
    .where(eq(schema.invoices.id, foreign?.id ?? ""));
});

test("sending a quote marks it sent, which is what the customer can see", async () => {
  const quoteId = await sentQuote(contactId, 33000);
  // sentQuote sets the status directly; here we exercise the real path
  await db
    .update(schema.quotes)
    .set({ status: "draft" })
    .where(eq(schema.quotes.id, quoteId));

  const res = await app.request(`http://localhost/api/quotes/${quoteId}/send`, {
    method: "POST",
    headers,
  });
  expect(res.status).toBe(200);

  const [quote] = await db
    .select()
    .from(schema.quotes)
    .where(eq(schema.quotes.id, quoteId));
  expect(quote?.status).toBe("sent");

  /*
   * And it has a page to read. The email says "Read and accept this quote"
   * and opens the customer's page, which had the number, the total and an
   * Accept button; the business's own screen said "No link sent" of a quote
   * it had just emailed, because nothing published it.
   */
  expect(quote?.published).toBe(true);
  expect(quote?.shareToken).toBeTruthy();
  const page = await app.request(
    `http://localhost/share/quote/${quote?.shareToken}`,
  );
  expect(page.status).toBe(200);
  expect(await page.text()).toContain(quote?.number ?? "no number");
  const [customer] = await db
    .select({ portalToken: schema.contacts.portalToken })
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contactId));
  const portal = await app.request(
    `http://localhost/portal/${customer?.portalToken}`,
  );
  expect(await portal.text()).toContain(
    `<a href="/share/quote/${quote?.shareToken}">${quote?.number}</a>`,
  );

  // Sent a second time, it keeps the address it was first sent with.
  await app.request(`http://localhost/api/quotes/${quoteId}/send`, {
    method: "POST",
    headers,
  });
  const [again] = await db
    .select({ shareToken: schema.quotes.shareToken })
    .from(schema.quotes)
    .where(eq(schema.quotes.id, quoteId));
  expect(again?.shareToken).toBe(quote?.shareToken ?? null);

  const timeline = await db
    .select()
    .from(schema.activities)
    .where(eq(schema.activities.contactId, contactId));
  expect(
    timeline.some((a) => a.body?.includes(`Sent quote ${quote?.number}`)),
  ).toBe(true);
});

test("a quote with no customer cannot be sent", async () => {
  const created = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      currency: "USD",
      lines: [
        {
          description: "Nobody's work",
          quantity: 1,
          unitPrice: 100,
          taxRateBp: 0,
        },
      ],
    }),
  });
  const { quote } = (await created.json()) as { quote: { id: string } };

  const res = await app.request(
    `http://localhost/api/quotes/${quote.id}/send`,
    {
      method: "POST",
      headers,
    },
  );
  expect(res.status).toBe(400);
});

// Sent again once accepted, it went back to "sent": out of the Accepted
// list and offered on the customer's page as open.
test("an answered quote is not sent again", async () => {
  const quoteId = await sentQuote(contactId);
  await db
    .update(schema.quotes)
    .set({ status: "accepted" })
    .where(eq(schema.quotes.id, quoteId));
  const res = await app.request(`http://localhost/api/quotes/${quoteId}/send`, {
    method: "POST",
    headers,
  });
  expect(res.status).toBe(409);
  const [after] = await db
    .select({ status: schema.quotes.status })
    .from(schema.quotes)
    .where(eq(schema.quotes.id, quoteId));
  expect(after?.status).toBe("accepted");
});

test("the quote list is this organization's only", async () => {
  const res = await app.request("http://localhost/api/quotes", { headers });
  const { quotes } = (await res.json()) as {
    quotes: { organizationId: string }[];
  };
  expect(quotes.length).toBeGreaterThan(0);
  expect(quotes.every((q) => q.organizationId === orgId)).toBe(true);
});

test("a customer accepting a quote raises an invoice that reaches the books", async () => {
  // Converting a quote used to create the invoice and post nothing, so the
  // revenue existed on the document and nowhere in the accounts.
  const quoteId = await sentQuote(contactId);
  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const token = new URL(((await minted.json()) as { url: string }).url).pathname
    .split("/")
    .pop() as string;

  const res = await app.request(
    `http://localhost/portal/${token}/quotes/${quoteId}/accept`,
    { method: "POST" },
  );
  expect(res.status).toBe(303);

  const [quote] = await db
    .select()
    .from(schema.quotes)
    .where(eq(schema.quotes.id, quoteId));
  expect(quote?.status).toBe("accepted");

  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.quoteId, quoteId));
  expect(invoice?.totalCents).toBe(45000);
  // An invoice with no due date can never be late, so it never appears on the
  // list of who owes you.
  expect(invoice?.dueDate).not.toBeNull();
  expect(invoice?.dueDate?.getTime()).toBeGreaterThan(Date.now());

  const lines = await ledgerFor(`invoice:${invoice?.id}`);
  expect(lines.length).toBeGreaterThan(0);
  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = lines.reduce((sum, l) => sum + l.creditCents, 0);
  expect(debits).toBe(credits);
  expect(debits).toBe(45000);
});

test("a quote cannot be accepted twice", async () => {
  // Twice would mean two invoices for one piece of work.
  const quoteId = await sentQuote(contactId, 12000);
  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const token = new URL(((await minted.json()) as { url: string }).url).pathname
    .split("/")
    .pop() as string;

  const first = await app.request(
    `http://localhost/portal/${token}/quotes/${quoteId}/accept`,
    { method: "POST" },
  );
  expect(first.status).toBe(303);

  const again = await app.request(
    `http://localhost/portal/${token}/quotes/${quoteId}/accept`,
    { method: "POST" },
  );
  expect(again.status).toBe(404);

  const invoices = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.quoteId, quoteId));
  expect(invoices).toHaveLength(1);
});

// And pressed several times at once, which the portal's plain form allows:
// every press reads the quote as still "sent" before any of them writes.
test("a quote accepted four times at once raises one invoice and one note", async () => {
  const quoteId = await sentQuote(contactId, 13000);
  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const token = new URL(((await minted.json()) as { url: string }).url).pathname
    .split("/")
    .pop() as string;

  const results = await Promise.all(
    [1, 2, 3, 4].map(() =>
      app.request(`http://localhost/portal/${token}/quotes/${quoteId}/accept`, {
        method: "POST",
      }),
    ),
  );
  expect(results.filter((r) => r.status === 303)).toHaveLength(1);

  const invoices = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.quoteId, quoteId));
  expect(invoices).toHaveLength(1);

  const [quote] = await db
    .select({ number: schema.quotes.number })
    .from(schema.quotes)
    .where(eq(schema.quotes.id, quoteId));
  const notes = await db
    .select({ body: schema.activities.body })
    .from(schema.activities)
    .where(eq(schema.activities.contactId, contactId));
  expect(
    notes.filter((n) => n.body?.startsWith(`Accepted quote ${quote?.number} `)),
  ).toHaveLength(1);
});

/**
 * A price the business stopped standing behind cannot be taken.
 *
 * "Valid until" was printed on the quote and read by nothing on the way in, so
 * a customer holding last spring's link could accept last spring's price in
 * the autumn and raise an invoice — posted to the books — at a figure the
 * business had withdrawn by letting it lapse. Found 10 October 2026.
 */
test("a quote past its valid-until day cannot be accepted from the portal", async () => {
  const quoteId = await sentQuote(contactId, 15000);
  await db
    .update(schema.quotes)
    .set({ validUntil: new Date("2020-01-31T00:00:00Z") })
    .where(eq(schema.quotes.id, quoteId));
  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const token = new URL(((await minted.json()) as { url: string }).url).pathname
    .split("/")
    .pop() as string;

  const page = await app.request(`http://localhost/portal/${token}`);
  expect(await page.text()).not.toContain(`${quoteId}/accept`);

  const res = await app.request(
    `http://localhost/portal/${token}/quotes/${quoteId}/accept`,
    { method: "POST" },
  );
  expect(res.status).toBe(404);
  const invoices = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.quoteId, quoteId));
  expect(invoices).toHaveLength(0);
});

/**
 * And nothing in the bin answers a customer.
 *
 * The portal's invoice list left the bin out and its quotes did not, and
 * neither did the accept route or the shared-document page — so a quote the
 * business had thrown away was still offered, and accepting it raised an
 * invoice. Found 10 October 2026.
 */
test("a binned quote or invoice is not offered, accepted or shown on its link", async () => {
  const quoteId = await sentQuote(contactId, 16000);
  await db
    .update(schema.quotes)
    .set({ deletedAt: new Date() })
    .where(eq(schema.quotes.id, quoteId));
  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const token = new URL(((await minted.json()) as { url: string }).url).pathname
    .split("/")
    .pop() as string;

  const page = await app.request(`http://localhost/portal/${token}`);
  expect(await page.text()).not.toContain(`${quoteId}/accept`);
  const accept = await app.request(
    `http://localhost/portal/${token}/quotes/${quoteId}/accept`,
    { method: "POST" },
  );
  expect(accept.status).toBe(404);

  const shareToken = "b".repeat(40) + suffix;
  await db
    .update(schema.quotes)
    .set({ shareToken, published: true })
    .where(eq(schema.quotes.id, quoteId));
  const shared = await app.request(
    `http://localhost/share/quote/${shareToken}`,
  );
  expect(shared.status).toBe(404);
});

test("a customer cannot accept somebody else's quote", async () => {
  const [other] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Another customer",
      email: `another-${suffix}@example.test`,
    })
    .returning();
  const theirQuote = await sentQuote(other?.id ?? "", 88800);

  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const token = new URL(((await minted.json()) as { url: string }).url).pathname
    .split("/")
    .pop() as string;

  const res = await app.request(
    `http://localhost/portal/${token}/quotes/${theirQuote}/accept`,
    { method: "POST" },
  );
  expect(res.status).toBe(404);

  const invoices = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.quoteId, theirQuote));
  expect(invoices).toHaveLength(0);
});

test("minting a link for another organization's contact is a 404", async () => {
  const [foreign] = await db
    .insert(schema.contacts)
    .values({ organizationId: `org_other_${suffix}`, name: "Not yours" })
    .returning();

  const res = await app.request(
    `http://localhost/api/contacts/${foreign?.id}/portal-link`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(404);
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.id, foreign?.id ?? ""));
});

test("the invoice list only returns this organization's rows", async () => {
  const res = await app.request("http://localhost/api/invoices", { headers });
  const body = (await res.json()) as {
    invoices: { organizationId: string }[];
  };
  expect(body.invoices.length).toBeGreaterThan(0);
  expect(body.invoices.every((i) => i.organizationId === orgId)).toBe(true);
});

/**
 * The shape a client gets wrong most often is the field names on a line.
 *
 * A line with no price at all used to multiply out to NaN, reach Postgres,
 * and come back as a bare 500 with a stack trace in the logs — no indication
 * of which field was wrong.
 */
test("a malformed invoice line is a 400 that names the problem", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Consumer unit replacement",
          quantity: 1,
          // The price under no name this accepts.
          priceInPennies: 48500,
        },
      ],
    }),
  });

  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string };
  expect(body.error).toContain("unitPrice");
  expect(body.error).toContain("line 1");
});

test("a price may be sent under either name", async () => {
  // `unitPrice` is what the recurring job and the other modules have always
  // sent; `unitPriceCents` is the clearer name and what the column is called.
  // Refusing either would have broken callers that have worked for months.
  for (const field of ["unitPrice", "unitPriceCents"]) {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        lines: [
          { description: `Priced by ${field}`, quantity: 1, [field]: 1000 },
        ],
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { invoice: { totalCents: number } };
    expect(body.invoice.totalCents).toBe(1000);
  }
});

test("a malformed quote line is refused the same way", async () => {
  const res = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Survey", quantity: 1, unitPrice: "500" }],
    }),
  });
  expect(res.status).toBe(400);
});

test("an edit's lines that are not lines are refused, and the lines kept", async () => {
  const made = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      status: "draft",
      lines: [{ description: "Kept line", quantity: 1, unitPrice: 2500 }],
    }),
  });
  const { invoice } = (await made.json()) as { invoice: { id: string } };
  for (const lines of ["Kept line", { description: "x" }, [null], ["x"]]) {
    const res = await app.request(
      `http://localhost/api/invoices/${invoice.id}`,
      { method: "PATCH", headers, body: JSON.stringify({ lines }) },
    );
    expect(res.status, JSON.stringify(lines)).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("lines");
  }
  const kept = await db
    .select({ description: schema.invoiceLines.description })
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  expect(kept.map((l) => l.description)).toEqual(["Kept line"]);
});

test("a rejected invoice leaves nothing behind", async () => {
  const before = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));

  await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      // Refused for the price it does not carry, so nothing should be written.
      lines: [{ description: "Bad", quantity: 1, priceInPennies: 100 }],
    }),
  });

  const after = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  expect(after).toHaveLength(before.length);
});

/**
 * An invoice with no due date is invisible to overdue chasing.
 *
 * The overdue chase filters on `dueDate is not null`, so an invoice
 * created without one can never age, never be chased and never appear in
 * receivables with a meaningful age — it is simply money the business is never
 * reminded to ask for. The form left the field blank and optional.
 */
test("an invoice created without a due date still gets one", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "No terms given",
          quantity: 1,
          unitPrice: 5000,
          taxRateBp: 0,
        },
      ],
    }),
  });
  expect(res.status).toBe(201);

  const { invoice } = (await res.json()) as { invoice: { id: string } };
  const [row] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));

  const dueDate = row?.dueDate;
  if (!dueDate) throw new Error("an invoice must carry a due date");
  // Thirty days, counted on a calendar: a due date is a day, so measuring it
  // from this instant gives a fraction that depends on the hour the suite runs.
  expect(daysLate(dueDate, new Date(), null)).toBe(-30);
});

/**
 * And the thirty days is the fallback, not the rule.
 *
 * `defaultDueDays` has been a column on `invoicing_settings` since the module
 * was written, offered by the settings route and validated to 0–365. Nothing
 * read it. A business that told the product its customers get fourteen days
 * went on raising invoices due in thirty, and the form's hint said "thirty
 * days" as though that were the arrangement.
 *
 * Asserted through the route rather than against the helper, because a correct
 * helper no caller reaches is the bug this is.
 */
test("a business that said how long its customers get is believed", async () => {
  await db
    .insert(schema.invoicingSettings)
    .values({ organizationId: orgId, defaultDueDays: 14 })
    .onConflictDoUpdate({
      target: schema.invoicingSettings.organizationId,
      set: { defaultDueDays: 14 },
    });
  try {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        lines: [
          { description: "Net 14", quantity: 1, unitPrice: 5000, taxRateBp: 0 },
        ],
      }),
    });
    expect(res.status).toBe(201);
    const { invoice } = (await res.json()) as { invoice: { id: string } };
    const [row] = await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invoice.id));
    const dueDate = row?.dueDate;
    if (!dueDate) throw new Error("an invoice must carry a due date");
    expect(daysLate(dueDate, new Date(), null)).toBe(-14);
  } finally {
    // Back to the column default, so the test above keeps answering thirty
    // whichever order the file runs in.
    await db
      .update(schema.invoicingSettings)
      .set({ defaultDueDays: 30 })
      .where(eq(schema.invoicingSettings.organizationId, orgId));
  }
});

/**
 * And the terms the business set are printed on the invoice.
 *
 * `defaultPaymentTerms` says of itself that it is "printed at the foot of every
 * document that does not override it". It was printed on none: the share page,
 * the PDF and the e-invoice all read `invoices.paymentTerms` with no fallback,
 * so a business that set its terms once saw them in the settings panel and
 * nowhere a customer would ever look.
 *
 * Filled at creation rather than at render, because an invoice is a record of
 * what was agreed — changing the setting in March must not rewrite January's.
 */
test("the business's own terms reach an invoice that names none", async () => {
  await db
    .insert(schema.invoicingSettings)
    .values({
      organizationId: orgId,
      defaultPaymentTerms: "Net 30, 2% monthly",
    })
    .onConflictDoUpdate({
      target: schema.invoicingSettings.organizationId,
      set: { defaultPaymentTerms: "Net 30, 2% monthly" },
    });
  try {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        lines: [
          { description: "Terms", quantity: 1, unitPrice: 5000, taxRateBp: 0 },
        ],
      }),
    });
    expect(res.status).toBe(201);
    const { invoice } = (await res.json()) as { invoice: { id: string } };
    const [row] = await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invoice.id));
    expect(row?.paymentTerms).toBe("Net 30, 2% monthly");
  } finally {
    await db
      .update(schema.invoicingSettings)
      .set({ defaultPaymentTerms: null })
      .where(eq(schema.invoicingSettings.organizationId, orgId));
  }
});

/** And what the form typed still wins over the setting. */
test("terms typed on the document override the business's own", async () => {
  await db
    .insert(schema.invoicingSettings)
    .values({ organizationId: orgId, defaultPaymentTerms: "Net 30" })
    .onConflictDoUpdate({
      target: schema.invoicingSettings.organizationId,
      set: { defaultPaymentTerms: "Net 30" },
    });
  try {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        paymentTerms: "Due on receipt",
        lines: [
          { description: "Terms", quantity: 1, unitPrice: 5000, taxRateBp: 0 },
        ],
      }),
    });
    const { invoice } = (await res.json()) as { invoice: { id: string } };
    const [row] = await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invoice.id));
    expect(row?.paymentTerms).toBe("Due on receipt");
  } finally {
    await db
      .update(schema.invoicingSettings)
      .set({ defaultPaymentTerms: null })
      .where(eq(schema.invoicingSettings.organizationId, orgId));
  }
});

test("a due date the business chose is kept", async () => {
  const chosen = "2027-02-01";
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      dueDate: chosen,
      lines: [
        { description: "Net 14", quantity: 1, unitPrice: 5000, taxRateBp: 0 },
      ],
    }),
  });
  const { invoice } = (await res.json()) as { invoice: { id: string } };
  const [row] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(row?.dueDate?.toISOString().slice(0, 10)).toBe(chosen);
});

/**
 * The customer portal is a public path that does database work on every hit,
 * on a box that is often the smallest one the customer could rent. Scheduling,
 * the shop and forms all carry a limit; this one did not.
 */
test("the customer portal stops answering a flood", async () => {
  resetRateLimits();
  const codes = new Set<number>();
  for (let i = 0; i < 35; i += 1) {
    const res = await app.request("http://localhost/portal/not-a-real-token", {
      headers: { "x-real-ip": "203.0.113.9" },
    });
    codes.add(res.status);
  }
  expect(codes.has(429)).toBe(true);
  resetRateLimits();
});

test("a wrong token is refused the same way whether or not it exists", async () => {
  // The reply must not tell an attacker they got closer.
  resetRateLimits();
  const missing = await app.request(
    "http://localhost/portal/aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  );
  const malformed = await app.request("http://localhost/portal/short");
  expect(missing.status).toBe(malformed.status);
  resetRateLimits();
});

/**
 * An invoice with no due date can never be late.
 *
 * It sits outside every aging bucket, the overdue chase skips it, and it never
 * reaches the dashboard's overdue figure — so it is money the business is
 * never reminded to ask for. Found by converting a quote the way somebody
 * would on their first afternoon: the portal's acceptance path set a date and
 * the staff conversion did not, which meant which screen accepted the work
 * decided whether the bill would ever be chased.
 */
test("converting a quote produces an invoice that can be chased", async () => {
  const quoted = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Oak worktop",
          quantity: 1,
          unitPrice: 128000,
          taxRateBp: 875,
        },
      ],
    }),
  });
  const { quote } = (await quoted.json()) as { quote: { id: string } };

  const converted = await app.request(
    `http://localhost/api/quotes/${quote.id}/convert`,
    { method: "POST", headers },
  );
  const { invoice } = (await converted.json()) as {
    invoice: { dueDate: string | null };
  };

  expect(invoice.dueDate).not.toBeNull();
  /*
   * Thirty days as a calendar counts them, not as a clock does.
   *
   * A due date is a day, held at midnight, so measuring it from `Date.now()`
   * gives twenty-nine and a half — and `Math.round` of that flips at exactly
   * midday UTC. The assertion passed every morning and failed every afternoon
   * from the moment the default due date became a date, which is a test that
   * would have been called flaky and retried.
   */
  const days = daysLate(new Date(invoice.dueDate as string), new Date(), null);
  expect(days).toBe(-30);
});

/**
 * One quote, read to be looked at rather than edited.
 *
 * The screen that shows a quote needs three things the editor never did: who
 * it is made out to as their copy prints it, whether its last day has gone,
 * and what it became. Each is answered by the server, so the screen and the
 * list agree and no browser clock decides what day it is.
 */
test("a quote read on its own says who it is for, whether it lapsed, and what it became", async () => {
  const [company] = await db
    .insert(schema.companies)
    .values({
      organizationId: orgId,
      name: "Côté Menuiserie",
      address: "12 rue Saint-Paul",
      city: "Montréal",
      state: "QC",
      postcode: "H2Y 1G1",
      country: "CA",
    })
    .returning();
  const [person] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "François Côté",
      companyId: company?.id,
    })
    .returning();

  const day = 86_400_000;
  const raise = async (validUntil: Date) => {
    const res = await app.request("http://localhost/api/quotes", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId: person?.id,
        currency: "USD",
        validUntil: validUntil.toISOString().slice(0, 10),
        lines: [{ description: "Shelving", quantity: 1, unitPrice: 40000 }],
      }),
    });
    return ((await res.json()) as { quote: { id: string } }).quote.id;
  };
  const read = async (id: string) =>
    (await (
      await app.request(`http://localhost/api/quotes/${id}`, { headers })
    ).json()) as {
      buyer: { name: string; company: string | null; address: string | null };
      expired: boolean;
      invoice: { id: string; number: string } | null;
    };

  // The organization has no zone set, so its day is the UTC day.
  const today = new Date();
  const endsToday = await read(await raise(today));
  expect(endsToday.buyer.name).toBe("François Côté");
  expect(endsToday.buyer.company).toBe("Côté Menuiserie");
  expect(endsToday.buyer.address).toContain("12 rue Saint-Paul");
  // Valid until today means today: expired only from the day after.
  expect(endsToday.expired).toBe(false);
  expect(endsToday.invoice).toBeNull();

  const lapsedId = await raise(new Date(today.getTime() - day));
  expect((await read(lapsedId)).expired).toBe(true);

  const converted = await app.request(
    `http://localhost/api/quotes/${lapsedId}/convert`,
    { method: "POST", headers },
  );
  const { invoice } = (await converted.json()) as {
    invoice: { id: string; number: string };
  };
  const after = await read(lapsedId);
  expect(after.invoice).toEqual({ id: invoice.id, number: invoice.number });
});

// ---------------------------------------------------------------------------
// Drafts, discounts and the banded tax
// ---------------------------------------------------------------------------

/**
 * A draft is not an accounting event.
 *
 * The reference lets an invoice be drafted, corrected, and only then sent —
 * which is how people actually work. Posting a journal entry for something
 * nobody has seen puts revenue in the books that may never be earned, and
 * removing it afterwards means a reversal for a document that never existed.
 */
test("a draft invoice writes nothing to the ledger", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      status: "draft",
      lines: [{ description: "Not sent yet", quantity: 1, unitPrice: 25_000 }],
    }),
  });
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as {
    invoice: { id: string; status: string };
  };
  expect(invoice.status).toBe("draft");

  const entries = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `invoice:${invoice.id}`));
  expect(entries).toHaveLength(0);
});

test("an invoice raised outright does post to the ledger", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [{ description: "Issued now", quantity: 1, unitPrice: 25_000 }],
    }),
  });
  const { invoice } = (await res.json()) as { invoice: { id: string } };

  const entries = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `invoice:${invoice.id}`));
  expect(entries).toHaveLength(1);
});

test("a discount comes off the income posted, not off nothing", async () => {
  // The discount never gets its own ledger line. It has already come off the
  // subtotal, and posting it separately would record revenue the business
  // never earned and then contra it — which reads as a refund on every report
  // that counts them.
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      discountType: "percent",
      discountValue: 1000, // 10%
      lines: [
        {
          description: "Discounted",
          quantity: 1,
          unitPrice: 10_000,
          taxRateBp: 0,
        },
      ],
    }),
  });
  const { invoice } = (await res.json()) as {
    invoice: {
      id: string;
      subtotalCents: number;
      discountCents: number;
      totalCents: number;
    };
  };
  expect(invoice.subtotalCents).toBe(10_000);
  expect(invoice.discountCents).toBe(1000);
  expect(invoice.totalCents).toBe(9000);

  const [entry] = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `invoice:${invoice.id}`));
  const lines = await db
    .select()
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, entry?.id ?? ""));

  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = lines.reduce((sum, l) => sum + l.creditCents, 0);
  expect(debits).toBe(credits);
  expect(debits).toBe(9000);
});

test("an invoice stores its tax banded by rate", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Standard",
          quantity: 1,
          unitPrice: 10_000,
          taxRateBp: 2000,
        },
        {
          description: "Also standard",
          quantity: 1,
          unitPrice: 5000,
          taxRateBp: 2000,
        },
        {
          description: "Reduced",
          quantity: 1,
          unitPrice: 10_000,
          taxRateBp: 500,
        },
      ],
    }),
  });
  const { invoice } = (await res.json()) as {
    invoice: { id: string; taxCents: number };
  };

  const bands = await db
    .select()
    .from(schema.documentTaxes)
    .where(eq(schema.documentTaxes.documentId, invoice.id));

  // Two bands, not three: two lines at the same rate are one line on a tax
  // return, which is the whole reason this is stored rather than derived.
  expect(bands).toHaveLength(2);
  const standard = bands.find((b) => b.rateBp === 2000);
  expect(standard?.taxableCents).toBe(15_000);
  expect(standard?.taxCents).toBe(3000);

  // And the bands add up to what the document says it charged.
  expect(bands.reduce((sum, b) => sum + b.taxCents, 0)).toBe(invoice.taxCents);
});

test("a tax rate belonging to another business is refused", async () => {
  // Charging no tax by accident is the expensive direction, so an unknown
  // definition is a refusal rather than a silent zero.
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Someone else's rate",
          quantity: 1,
          unitPrice: 1000,
          taxDefinitionId: "00000000-0000-0000-0000-000000000009",
        },
      ],
    }),
  });
  expect(res.status).toBe(400);
});

test("a fractional quantity survives being stored", async () => {
  // "1.5 hours" is an ordinary line on a service invoice, and an integer
  // quantity forces the business to fake it in the price.
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Site visit",
          quantityMilli: 1500,
          unitPrice: 6000,
          unit: "hour",
          taxRateBp: 0,
        },
      ],
    }),
  });
  const { invoice } = (await res.json()) as {
    invoice: { id: string; totalCents: number };
  };
  expect(invoice.totalCents).toBe(9000);

  const [line] = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  expect(line?.quantityMilli).toBe(1500);
  expect(line?.unit).toBe("hour");
});

// ---------------------------------------------------------------------------
// The lifecycle: issue, copy, void, credit
// ---------------------------------------------------------------------------

/** A draft with one line, for the lifecycle tests to act on. */
async function draftInvoice(unitPrice = 20_000): Promise<{
  id: string;
  number: string;
  totalCents: number;
}> {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      status: "draft",
      lines: [
        { description: "Work done", quantity: 1, unitPrice, taxRateBp: 0 },
      ],
    }),
  });
  const { invoice } = (await res.json()) as {
    invoice: { id: string; number: string; totalCents: number };
  };
  return invoice;
}

const entriesFor = (source: string) =>
  db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, source));

test("issuing a draft is what puts it in the books", async () => {
  const draft = await draftInvoice();
  expect(await entriesFor(`invoice:${draft.id}`)).toHaveLength(0);

  const res = await app.request(
    `http://localhost/api/invoices/${draft.id}/issue`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(200);
  expect(await entriesFor(`invoice:${draft.id}`)).toHaveLength(1);
});

/**
 * Issuing something that was raised weeks ago.
 *
 * A business adopting Sentrello halfway through its year has a back catalogue
 * to load, and revenue that belongs to June has to post to June or every
 * report built on the ledger is wrong for as long as the year lasts.
 */
test("an invoice issued with a past date posts to that month", async () => {
  const draft = await draftInvoice(50_000);
  const when = "2026-06-15";

  const res = await app.request(
    `http://localhost/api/invoices/${draft.id}/issue`,
    { method: "POST", headers, body: JSON.stringify({ issueDate: when }) },
  );
  expect(res.status).toBe(200);

  const [entry] = await entriesFor(`invoice:${draft.id}`);
  expect(entry).toBeDefined();
  expect(entry?.postedAt.toISOString().slice(0, 7)).toBe("2026-06");

  // The document agrees with the books it produced.
  const [row] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, draft.id));
  expect(row?.issueDate?.toISOString().slice(0, 10)).toBe(when);
});

test("a backdated entry still balances", async () => {
  // The whole point of the ledger. Backdating moves an entry, never unbalances
  // one.
  const draft = await draftInvoice(37_500);
  await app.request(`http://localhost/api/invoices/${draft.id}/issue`, {
    method: "POST",
    headers,
    body: JSON.stringify({ issueDate: "2026-07-02" }),
  });

  const [entry] = await entriesFor(`invoice:${draft.id}`);
  if (!entry) throw new Error("the backdated invoice posted no entry");
  const lines = await db
    .select()
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, entry.id));

  const debits = lines.reduce((sum, line) => sum + line.debitCents, 0);
  const credits = lines.reduce((sum, line) => sum + line.creditCents, 0);
  expect(debits).toBe(credits);
  expect(debits).toBe(37_500);
});

test("an invoice cannot be issued into the future", async () => {
  // Revenue that has not happened yet. Every report downstream would carry it.
  const draft = await draftInvoice();
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  const res = await app.request(
    `http://localhost/api/invoices/${draft.id}/issue`,
    { method: "POST", headers, body: JSON.stringify({ issueDate: tomorrow }) },
  );
  expect(res.status).toBe(400);
  expect(await entriesFor(`invoice:${draft.id}`)).toHaveLength(0);
});

/**
 * The path most invoices actually take.
 *
 * The web form saves straight to "open" — a draft is the exception, not the
 * rule — and that route already accepted a back-dated issue date for a
 * business loading its catalogue. It then posted every one of those entries
 * with today's date, so the document said June and the ledger said today.
 */
test("an invoice raised open on a past date posts to that month", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      issueDate: "2026-06-20",
      lines: [
        {
          description: "June work",
          quantity: 1,
          unitPrice: 44_000,
          taxRateBp: 0,
        },
      ],
    }),
  });
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as { invoice: { id: string } };

  const [entry] = await entriesFor(`invoice:${invoice.id}`);
  expect(entry).toBeDefined();
  expect(entry?.postedAt.toISOString().slice(0, 7)).toBe("2026-06");
});

test("issuing with no date still means today", async () => {
  // The overwhelmingly common case, and the one that must not have changed.
  const draft = await draftInvoice(12_000);
  const res = await app.request(
    `http://localhost/api/invoices/${draft.id}/issue`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(200);

  const [entry] = await entriesFor(`invoice:${draft.id}`);
  const today = new Date().toISOString().slice(0, 10);
  expect(entry?.postedAt.toISOString().slice(0, 10)).toBe(today);
});

test("a draft cannot be issued twice", async () => {
  // Otherwise the same revenue is recorded as many times as somebody clicks.
  const draft = await draftInvoice();
  await app.request(`http://localhost/api/invoices/${draft.id}/issue`, {
    method: "POST",
    headers,
  });
  const again = await app.request(
    `http://localhost/api/invoices/${draft.id}/issue`,
    { method: "POST", headers },
  );
  expect(again.status).toBe(409);
  expect(await entriesFor(`invoice:${draft.id}`)).toHaveLength(1);
});

test("a copy is a fresh draft with its own number", async () => {
  const source = await draftInvoice(33_300);
  await app.request(`http://localhost/api/invoices/${source.id}/issue`, {
    method: "POST",
    headers,
  });

  const res = await app.request(
    `http://localhost/api/invoices/${source.id}/duplicate`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as {
    invoice: { id: string; number: string; status: string; totalCents: number };
  };

  expect(invoice.status).toBe("draft");
  expect(invoice.number).not.toBe(source.number);
  expect(invoice.totalCents).toBe(source.totalCents);

  // The copy is a draft, so it is not in the books until somebody issues it.
  expect(await entriesFor(`invoice:${invoice.id}`)).toHaveLength(0);

  const lines = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  expect(lines).toHaveLength(1);
});

test("voiding an issued invoice reverses it rather than deleting it", async () => {
  // A gap in an invoice sequence is the first thing an auditor asks about.
  const draft = await draftInvoice(15_000);
  await app.request(`http://localhost/api/invoices/${draft.id}/issue`, {
    method: "POST",
    headers,
  });

  const res = await app.request(
    `http://localhost/api/invoices/${draft.id}/void`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(200);

  const [row] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, draft.id));
  expect(row?.status).toBe("void");
  expect(row?.number).toBe(draft.number);

  // Both entries stand, and together they cancel — the reversal is the
  // issued entry with its sides swapped, so every account the issue touched
  // nets to zero, however many tax accounts that was.
  const issued = await entriesFor(`invoice:${draft.id}`);
  expect(issued).toHaveLength(1);
  const first = issued[0];
  if (!first) throw new Error("no issued entry");
  const reversal = await entriesFor(`reversal:${first.id}`);
  expect(reversal).toHaveLength(1);

  const perAccount = new Map<string, number>();
  for (const entry of [...issued, ...reversal]) {
    const lines = await db
      .select()
      .from(schema.journalLines)
      .where(eq(schema.journalLines.entryId, entry.id));
    for (const line of lines) {
      perAccount.set(
        line.accountId,
        (perAccount.get(line.accountId) ?? 0) +
          line.debitCents -
          line.creditCents,
      );
    }
  }
  for (const net of perAccount.values()) expect(net).toBe(0);
});

/**
 * A late fee is part of the invoice, so voiding the invoice voids the fee.
 *
 * The reminder sweep raises the total and posts the fee under its own source,
 * `late-fee:<id>`. The void reversed `invoice:<id>` alone, so a voided
 * invoice left its fee in Receivable and in Other Income for good — a debt
 * on the balance sheet against a document that says nothing is owed.
 */
test("voiding an invoice with a late fee on it reverses the fee too", async () => {
  const draft = await draftInvoice(10_000);
  await app.request(`http://localhost/api/invoices/${draft.id}/issue`, {
    method: "POST",
    headers,
  });
  // What the reminder sweep does when it charges one.
  const [receivable, otherIncome] = await Promise.all([
    ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
    ensureAccount(orgId, CORE_ACCOUNTS.otherIncome),
  ]);
  await db
    .update(schema.invoices)
    .set({
      lateFeeCents: 500,
      lateFeeAppliedAt: new Date(),
      totalCents: draft.totalCents + 500,
    })
    .where(eq(schema.invoices.id, draft.id));
  await postJournalEntry(orgId, "Late fee", `late-fee:${draft.id}`, [
    { accountId: receivable, debitCents: 500 },
    { accountId: otherIncome, creditCents: 500 },
  ]);

  const res = await app.request(
    `http://localhost/api/invoices/${draft.id}/void`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(200);

  const fee = await entriesFor(`late-fee:${draft.id}`);
  expect(fee).toHaveLength(1);
  expect(await entriesFor(`reversal:${fee[0]?.id}`)).toHaveLength(1);
});

test("an invoice with money against it is credited, not voided", async () => {
  // Pretending a paid invoice never happened loses the payment.
  const draft = await draftInvoice(10_000);
  await app.request(`http://localhost/api/invoices/${draft.id}/issue`, {
    method: "POST",
    headers,
  });
  await app.request(`http://localhost/api/invoices/${draft.id}/payments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ amountCents: 4000 }),
  });

  const refused = await app.request(
    `http://localhost/api/invoices/${draft.id}/void`,
    { method: "POST", headers },
  );
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toContain("credit note");

  const credited = await app.request(
    `http://localhost/api/invoices/${draft.id}/credit`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 4000 }) },
  );
  expect(credited.status).toBe(201);
  const { creditNote } = (await credited.json()) as {
    creditNote: { id: string; kind: string; referenceInvoiceId: string };
  };
  expect(creditNote.kind).toBe("credit_note");
  expect(creditNote.referenceInvoiceId).toBe(draft.id);
  expect(await entriesFor(`credit-note:${creditNote.id}`)).toHaveLength(1);
});

test("a credit note cannot be larger than what it credits", async () => {
  // More than the invoice is a payment to the customer, not a credit.
  const draft = await draftInvoice(5000);
  await app.request(`http://localhost/api/invoices/${draft.id}/issue`, {
    method: "POST",
    headers,
  });
  const res = await app.request(
    `http://localhost/api/invoices/${draft.id}/credit`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 999_999 }) },
  );
  expect(res.status).toBe(400);
});

test("a share link is minted once and kept, unless it is rotated", async () => {
  // A link already sent has to keep working; rotating is what to do when one
  // has gone somewhere it should not have.
  const draft = await draftInvoice();
  const first = await app.request(
    `http://localhost/api/invoices/${draft.id}/share`,
    { method: "POST", headers },
  );
  const a = (await first.json()) as { url: string };

  const second = await app.request(
    `http://localhost/api/invoices/${draft.id}/share`,
    { method: "POST", headers },
  );
  expect(((await second.json()) as { url: string }).url).toBe(a.url);

  const rotated = await app.request(
    `http://localhost/api/invoices/${draft.id}/share?rotate=1`,
    { method: "POST", headers },
  );
  expect(((await rotated.json()) as { url: string }).url).not.toBe(a.url);
});

// ---------------------------------------------------------------------------
// The shared document, and the read receipt
// ---------------------------------------------------------------------------

async function sharedInvoice(): Promise<{ id: string; url: string }> {
  const draft = await draftInvoice(12_500);
  await app.request(`http://localhost/api/invoices/${draft.id}/issue`, {
    method: "POST",
    headers,
  });
  const res = await app.request(
    `http://localhost/api/invoices/${draft.id}/share`,
    { method: "POST", headers },
  );
  const { url } = (await res.json()) as { url: string };
  return { id: draft.id, url };
}

test("a shared invoice opens for somebody with no account", async () => {
  const { url } = await sharedInvoice();
  const res = await app.request(url);
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain("Invoice");
  expect(html).toContain("125.00");
});

test("opening it records that they saw it, and when they first did", async () => {
  // "I never received it" is the most common thing said on a chasing call.
  const { id, url } = await sharedInvoice();

  const before = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, id));
  expect(before[0]?.firstViewedAt).toBeNull();
  expect(before[0]?.viewCount).toBe(0);

  await app.request(url);
  const [first] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, id));
  expect(first?.firstViewedAt).toBeTruthy();
  expect(first?.viewCount).toBe(1);

  // Opening it again counts, but the first time is not overwritten — the
  // question a business asks is "did they ever see it".
  await app.request(url);
  const [second] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, id));
  expect(second?.viewCount).toBe(2);
  expect(second?.firstViewedAt?.getTime()).toBe(
    first?.firstViewedAt?.getTime(),
  );
  expect(second?.lastViewedAt).toBeTruthy();
});

/**
 * The business looking at its own link is not the customer opening it.
 *
 * A signed-in member of staff who opened the page to check it made the
 * invoice read "Opened 1 time" before the customer had been sent anything.
 */
test("an open by somebody signed in at the business is not counted", async () => {
  const { id, url } = await sharedInvoice();
  const seen = async () =>
    (
      await db
        .select({
          viewCount: schema.invoices.viewCount,
          firstViewedAt: schema.invoices.firstViewedAt,
        })
        .from(schema.invoices)
        .where(eq(schema.invoices.id, id))
    )[0];

  const own = await app.request(url, { headers });
  expect(own.status).toBe(200);
  expect(await seen()).toEqual({ viewCount: 0, firstViewedAt: null });

  // A cookie that is nobody's session is a customer's browser: counted.
  await app.request(url, { headers: { cookie: "theme=dark" } });
  expect((await seen())?.viewCount).toBe(1);
  await app.request(url);
  expect((await seen())?.viewCount).toBe(2);
});

test("unsharing takes it offline without losing the link", async () => {
  const { id, url } = await sharedInvoice();
  expect((await app.request(url)).status).toBe(200);

  await app.request(`http://localhost/api/invoices/${id}/unshare`, {
    method: "POST",
    headers,
  });
  expect((await app.request(url)).status).toBe(404);

  // And sharing again gives back the same address, so anything already sent
  // starts working again rather than needing to be resent.
  const again = await app.request(`http://localhost/api/invoices/${id}/share`, {
    method: "POST",
    headers,
  });
  expect(((await again.json()) as { url: string }).url).toBe(url);
});

test("a guessed token is a 404, not a hint", async () => {
  // Telling somebody a token is real but not for them is telling them
  // something. Both answers are the same.
  const short = await app.request("http://localhost/share/invoice/abc");
  expect(short.status).toBe(404);

  const long = await app.request(
    `http://localhost/share/invoice/${"0".repeat(48)}`,
  );
  expect(long.status).toBe(404);
});

test("a draft is never readable on a link", async () => {
  // Sharing publishes; a draft that was shared and then reverted must not
  // stay open to whoever has the address.
  const draft = await draftInvoice();
  const res = await app.request(
    `http://localhost/api/invoices/${draft.id}/share`,
    { method: "POST", headers },
  );
  const { url } = (await res.json()) as { url: string };

  await app.request(`http://localhost/api/invoices/${draft.id}/unshare`, {
    method: "POST",
    headers,
  });
  expect((await app.request(url)).status).toBe(404);
});

test("a draft owes nothing, because nobody has been asked", async () => {
  // The figure in the "owed" column is the one people quote to an accountant.
  // A draft's total sitting in it is money the business has no claim to.
  const draft = await draftInvoice(50_000);
  const res = await app.request("http://localhost/api/invoices?tab=draft", {
    headers,
  });
  const { invoices } = (await res.json()) as {
    invoices: { id: string; totalCents: number; balanceCents: number }[];
  };
  const mine = invoices.find((i) => i.id === draft.id);
  expect(mine?.totalCents).toBe(50_000);
  expect(mine?.balanceCents).toBe(0);
});

test("an issued invoice does owe, and paying it clears the balance", async () => {
  const draft = await draftInvoice(30_000);
  await app.request(`http://localhost/api/invoices/${draft.id}/issue`, {
    method: "POST",
    headers,
  });

  const owing = async () => {
    const res = await app.request("http://localhost/api/invoices?tab=all", {
      headers,
    });
    const { invoices } = (await res.json()) as {
      invoices: { id: string; balanceCents: number }[];
    };
    return invoices.find((i) => i.id === draft.id)?.balanceCents;
  };

  expect(await owing()).toBe(30_000);
  await app.request(`http://localhost/api/invoices/${draft.id}/payments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ amountCents: 10_000 }),
  });
  expect(await owing()).toBe(20_000);
});

test("the tab counts add up to what the tabs actually hold", async () => {
  // The counts are what the screen leads with; a count that disagrees with
  // the list under it is worse than no count.
  const { counts } = (await (
    await app.request("http://localhost/api/invoices/counts", { headers })
  ).json()) as { counts: Record<string, number> };

  for (const tab of ["draft", "unpaid", "paid", "void"]) {
    const { total } = (await (
      await app.request(`http://localhost/api/invoices?tab=${tab}`, { headers })
    ).json()) as { total: number };
    expect(total).toBe(counts[tab] ?? -1);
  }
});

/**
 * An invoice that stands in the books cannot be filed away.
 *
 * The published page has said so since the module shipped — "an invoice that has
 * posted to the ledger cannot vanish at all, since the books would stop
 * balancing; it is credited instead" — and nothing enforced it. Filing one took
 * it out of receivables, because the owing query excludes a filed document,
 * while its journal entry stayed posted. So Invoicing said the customer owed
 * nothing and the balance sheet went on carrying the debt: money a business is
 * owed, off every list that would have chased it, with the asset still on the
 * books and nothing reconciling the two.
 */
test("an invoice standing in the books refuses to be filed away", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Posted work",
          quantity: 1,
          unitPrice: 9_900,
          taxRateBp: 0,
        },
      ],
    }),
  });
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as { invoice: { id: string } };

  const refused = await app.request(
    `http://localhost/api/invoices/${invoice.id}`,
    { method: "DELETE", headers },
  );
  expect(refused.status).toBe(409);
  // It says what to do instead, which is the half a 409 usually leaves out.
  expect((await refused.text()).toLowerCase()).toContain("credit it");

  // Still there, and still owed.
  const [row] = await db
    .select({ deletedAt: schema.invoices.deletedAt })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(row?.deletedAt).toBeNull();

  /*
   * And voiding it first makes it filable, because a void reverses the entry:
   * the books net to nothing, so nothing moves when it is put away. That is the
   * documented route out, and the guard has to leave it open.
   */
  const voided = await app.request(
    `http://localhost/api/invoices/${invoice.id}/void`,
    { method: "POST", headers },
  );
  expect(voided.status).toBe(200);
  const filed = await app.request(
    `http://localhost/api/invoices/${invoice.id}`,
    { method: "DELETE", headers },
  );
  expect(filed.status).toBe(200);
});

test("a deleted invoice leaves the list without losing its number", async () => {
  const draft = await draftInvoice();
  await app.request(`http://localhost/api/invoices/${draft.id}`, {
    method: "DELETE",
    headers,
  });

  const live = (await (
    await app.request("http://localhost/api/invoices?tab=all", { headers })
  ).json()) as { invoices: { id: string }[] };
  expect(live.invoices.map((i) => i.id)).not.toContain(draft.id);

  const binned = (await (
    await app.request("http://localhost/api/invoices?tab=deleted", { headers })
  ).json()) as { invoices: { id: string; number: string }[] };
  const found = binned.invoices.find((i) => i.id === draft.id);
  expect(found?.number).toBe(draft.number);

  // And it comes back.
  await app.request(`http://localhost/api/invoices/${draft.id}/restore`, {
    method: "POST",
    headers,
  });
  const back = (await (
    await app.request("http://localhost/api/invoices?tab=all", { headers })
  ).json()) as { invoices: { id: string }[] };
  expect(back.invoices.map((i) => i.id)).toContain(draft.id);
});

// ---------------------------------------------------------------------------
// Turning a quote into an invoice
// ---------------------------------------------------------------------------

test("a quote becomes an invoice once, and refuses to do it twice", async () => {
  // Two bills for the same work, two journal entries for the same revenue,
  // and a customer who has to be talked down. The guard is in the conversion
  // itself rather than the route, because the customer portal converts too.
  const quoteId = await sentQuote(contactId, 120_000);

  const first = await app.request(
    `http://localhost/api/quotes/${quoteId}/convert`,
    { method: "POST", headers },
  );
  expect(first.status).toBe(201);
  const { invoice } = (await first.json()) as { invoice: { id: string } };

  const [quote] = await db
    .select()
    .from(schema.quotes)
    .where(eq(schema.quotes.id, quoteId));
  expect(quote?.status).toBe("accepted");
  expect(quote?.convertedInvoiceId).toBe(invoice.id);

  const second = await app.request(
    `http://localhost/api/quotes/${quoteId}/convert`,
    { method: "POST", headers },
  );
  expect(second.status).toBe(409);
  const body = (await second.json()) as { error: string; invoiceId: string };
  // And it says which invoice it already became, rather than "not found" —
  // which is the message that has somebody raising a duplicate by hand.
  expect(body.error).toContain("already");
  expect(body.invoiceId).toBe(invoice.id);

  // One invoice, and one journal entry for it.
  const invoices = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.quoteId, quoteId));
  expect(invoices).toHaveLength(1);
});

test("converting carries the whole line across, not a subset", async () => {
  // Dropping the unit or the fractional quantity turns "2.5 hours" into
  // "2 pieces" on the document the customer is actually asked to pay.
  const made = (await (
    await app.request("http://localhost/api/quotes", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        lines: [
          {
            description: "Second fix",
            quantityMilli: 2500,
            unitPrice: 6000,
            unit: "hour",
            taxRateBp: 0,
          },
        ],
      }),
    })
  ).json()) as { quote: { id: string; totalCents: number } };

  const res = await app.request(
    `http://localhost/api/quotes/${made.quote.id}/convert`,
    { method: "POST", headers },
  );
  const { invoice } = (await res.json()) as {
    invoice: { id: string; totalCents: number };
  };
  expect(invoice.totalCents).toBe(made.quote.totalCents);

  const [line] = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  expect(line?.quantityMilli).toBe(2500);
  expect(line?.unit).toBe("hour");
});

test("the quote's tax bands travel with it", async () => {
  // The customer agreed to the figure on the quote. Recomputing on the
  // invoice gives the same answer today and a different one after a rate
  // changes.
  const taxRes = await app.request("http://localhost/api/invoicing/taxes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Convert VAT", rateBp: 2000 }),
  });
  const { tax } = (await taxRes.json()) as { tax: { id: string } };

  const made = (await (
    await app.request("http://localhost/api/quotes", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        lines: [
          {
            description: "Banded work",
            quantity: 1,
            unitPrice: 10_000,
            taxDefinitionId: tax.id,
          },
        ],
      }),
    })
  ).json()) as { quote: { id: string } };

  const res = await app.request(
    `http://localhost/api/quotes/${made.quote.id}/convert`,
    { method: "POST", headers },
  );
  const { invoice } = (await res.json()) as { invoice: { id: string } };

  const bands = await db
    .select()
    .from(schema.documentTaxes)
    .where(eq(schema.documentTaxes.documentId, invoice.id));
  expect(bands).toHaveLength(1);
  expect(bands[0]?.name).toBe("Convert VAT");
  expect(bands[0]?.taxCents).toBe(2000);
  expect(bands[0]?.documentType).toBe("invoice");
});

test("a business's own branding reaches the document it sends", async () => {
  const made = await app.request("http://localhost/api/invoicing/templates", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Our letterhead",
      accentColor: "#1d4ed8",
      paperSize: "a4",
      footerNote: "Thank you for your business.",
    }),
  });
  expect(made.status).toBe(201);
  const { template } = (await made.json()) as {
    template: { id: string; isDefault: boolean };
  };
  // The first template a business makes is the one its documents use — one
  // nothing points at is a screen somebody filled in for nothing.
  expect(template.isDefault).toBe(true);

  const { url } = await sharedInvoice();
  const page = await (await app.request(url)).text();
  expect(page).toContain("--accent:#1d4ed8");
  expect(page).toContain("size:A4");
  expect(page).toContain("Thank you for your business.");
});

/**
 * A logo over the cap is refused as it arrives. The body has no `image`
 * field, so a route that parsed it first would answer "no image was sent";
 * only a cap on the stream answers 413 before reading it.
 */
test("a logo upload over the cap is refused before its body is parsed", async () => {
  const made = await app.request("http://localhost/api/invoicing/templates", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Heavy Logo" }),
  });
  const { template } = (await made.json()) as { template: { id: string } };
  const form = new FormData();
  form.append("padding", new File([new Uint8Array(6 * 1024 * 1024)], "x"));
  const res = await app.request(
    `http://localhost/api/invoicing/templates/${template.id}/logo`,
    {
      method: "POST",
      headers: { cookie: headers.get("cookie") ?? "" },
      body: form,
    },
  );
  expect(res.status).toBe(413);
});

test("wording on a template is text on the page, never markup", async () => {
  // The public document is same-origin with the application, so a script
  // stored here would run with an administrator's session the first time
  // somebody previewed the invoice.
  const made = await app.request("http://localhost/api/invoicing/templates", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Trouble",
      headerNote: "<script>fetch('/api/users')</script>",
    }),
  });
  const { template } = (await made.json()) as { template: { id: string } };
  await app.request(
    `http://localhost/api/invoicing/templates/${template.id}/default`,
    { method: "POST", headers },
  );

  const { url } = await sharedInvoice();
  const page = await (await app.request(url)).text();
  expect(page).not.toContain("<script>fetch");
  expect(page).toContain("&lt;script&gt;");
});

test("a colour that is not a colour never reaches the stylesheet", async () => {
  const res = await app.request("http://localhost/api/invoicing/templates", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Injected",
      accentColor: "#fff;}@import url(//evil.test/x.css);a{",
    }),
  });
  expect(res.status).toBe(400);

  const rows = await db
    .select()
    .from(schema.documentTemplates)
    .where(eq(schema.documentTemplates.organizationId, orgId));
  expect(rows.some((t) => t.accentColor?.includes("@import"))).toBe(false);
});

test("exactly one template is the default, and it is this business's own", async () => {
  const first = await app.request("http://localhost/api/invoicing/templates", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "One" }),
  });
  const second = await app.request("http://localhost/api/invoicing/templates", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Two" }),
  });
  const b = ((await second.json()) as { template: { id: string } }).template;
  await first.json();

  await app.request(
    `http://localhost/api/invoicing/templates/${b.id}/default`,
    { method: "POST", headers },
  );

  const listed = await app.request("http://localhost/api/invoicing/templates", {
    headers,
  });
  const { templates } = (await listed.json()) as {
    templates: { id: string; isDefault: boolean }[];
  };
  expect(templates.filter((t) => t.isDefault)).toHaveLength(1);
  expect(templates.find((t) => t.isDefault)?.id).toBe(b.id);

  // And somebody else's cannot be made this business's default.
  const theirOrg = await makeOrganization(crypto.randomUUID());
  const [theirs] = await db
    .insert(schema.documentTemplates)
    .values({ organizationId: theirOrg, name: "Theirs" })
    .returning();
  const stolen = await app.request(
    `http://localhost/api/invoicing/templates/${theirs?.id}/default`,
    { method: "POST", headers },
  );
  expect(stolen.status).toBe(404);
  const [untouched] = await db
    .select()
    .from(schema.documentTemplates)
    .where(eq(schema.documentTemplates.id, theirs?.id ?? ""));
  expect(untouched?.isDefault).toBe(false);

  await dropOrganization(theirOrg);
});

test("tax charged with no breakdown behind it is still shown", async () => {
  // Documents raised before the tax breakdown existed carry a figure and no
  // bands. Without a fallback row the totals jump from subtotal to total with
  // the difference unexplained, which is the first thing a customer queries.
  const { id, url } = await sharedInvoice();
  await db
    .update(schema.invoices)
    .set({ taxCents: 1_000, totalCents: 21_000 })
    .where(eq(schema.invoices.id, id));
  await db
    .delete(schema.documentTaxes)
    .where(eq(schema.documentTaxes.documentId, id));

  const page = await (await app.request(url)).text();
  expect(page).toContain("Tax");
  expect(page).toContain("$10.00");
});

/**
 * A payment belongs to the day the money arrived.
 *
 * Not the day somebody typed it in. Without the date on the entry, a period's
 * cash figures depend on when the bookkeeper got to their desk — and a cheque
 * that cleared on Friday reads as Monday's takings.
 */
test("a payment can be dated, and its entry carries that date", async () => {
  const { body } = await createInvoice([
    { description: "Backdated", quantity: 1, unitPrice: 5000 },
  ]);

  const paid = await app.request(
    `http://localhost/api/invoices/${body.invoice.id}/payments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        amountCents: 5000,
        receivedAt: "2026-01-05T00:00:00.000Z",
      }),
    },
  );
  expect(paid.status).toBe(201);
  const { payment } = (await paid.json()) as { payment: { id: string } };

  const [entry] = await db
    .select({ postedAt: schema.journalEntries.postedAt })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `payment:${payment.id}`));
  expect(entry?.postedAt.toISOString().slice(0, 10)).toBe("2026-01-05");
});

test("a payment with an unreadable date is refused", async () => {
  const { body } = await createInvoice([
    { description: "Bad date", quantity: 1, unitPrice: 1000 },
  ]);
  const res = await app.request(
    `http://localhost/api/invoices/${body.invoice.id}/payments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ amountCents: 1000, receivedAt: "not a date" }),
    },
  );
  expect(res.status).toBe(400);
});

test("a list sent for a payment's date is refused, not read as the year 500", async () => {
  const { body } = await createInvoice([
    { description: "Listed date", quantity: 1, unitPrice: 1000 },
  ]);
  const res = await app.request(
    `http://localhost/api/invoices/${body.invoice.id}/payments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ amountCents: 1000, receivedAt: ["500"] }),
    },
  );
  expect(res.status).toBe(400);
});

test("a list sent for a new invoice's due date is refused, not read as the year 500", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      dueDate: ["500"],
      lines: [{ description: "Listed date", quantity: 1, unitPrice: 1000 }],
    }),
  });
  expect(res.status).toBe(400);
  const named = await createInvoice(
    [{ description: "Named date", quantity: 1, unitPrice: 1000 }],
    "2026-11-15",
  );
  expect(named.res.status).toBe(201);
  expect(
    new Date(named.body.invoice.dueDate as unknown as string).toISOString(),
  ).toBe("2026-11-15T00:00:00.000Z");
});

/**
 * Pay early, pay less — and the books still balance.
 *
 * The saving is not a payment: no money arrived. It reduces what the invoice
 * asks for, and the part that never came is a sales discount rather than
 * income that quietly went missing. Getting that wrong leaves either a debt
 * nobody owes on the aging report or a journal entry that does not balance.
 */
test("an invoice can offer a discount for paying early, and taking it settles it", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 100_000 }],
      // 2% if paid within 10 days.
      earlyDiscountType: "percent",
      earlyDiscountValue: 200,
      earlyDiscountDays: 10,
    }),
  });
  expect(created.status).toBe(201);
  const { invoice } = (await created.json()) as {
    invoice: { id: string; totalCents: number };
  };
  expect(invoice.totalCents).toBe(100_000);

  // 2% of 1,000.00 is 20.00, so 980.00 settles it in full.
  const paid = await app.request(
    `http://localhost/api/invoices/${invoice.id}/payments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ amountCents: 98_000, applyEarlyDiscount: true }),
    },
  );
  expect(paid.status).toBe(201);
  const settled = (await paid.json()) as {
    status: string;
    balanceDue: number;
  };
  expect(settled.status).toBe("paid");
  expect(settled.balanceDue).toBe(0);

  // Taking it twice would forgive the saving twice.
  const again = await app.request(
    `http://localhost/api/invoices/${invoice.id}/payments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ amountCents: 100, applyEarlyDiscount: true }),
    },
  );
  expect(again.status).toBe(400);
});

test("the offer is refused once the window has closed", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 50_000 }],
      earlyDiscountType: "amount",
      earlyDiscountValue: 5_000,
      earlyDiscountDays: 5,
    }),
  });
  const { invoice } = (await created.json()) as { invoice: { id: string } };

  // Money that arrived a fortnight after issue is outside a five-day offer.
  const late = new Date();
  late.setDate(late.getDate() + 14);
  const res = await app.request(
    `http://localhost/api/invoices/${invoice.id}/payments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        amountCents: 45_000,
        applyEarlyDiscount: true,
        receivedAt: late.toISOString(),
      }),
    },
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("closed");
});

test("an invoice offering nothing refuses the discount rather than inventing one", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 1_000 }],
    }),
  });
  const { invoice } = (await created.json()) as { invoice: { id: string } };

  const res = await app.request(
    `http://localhost/api/invoices/${invoice.id}/payments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ amountCents: 900, applyEarlyDiscount: true }),
    },
  );
  expect(res.status).toBe(400);
});

test("a half-written offer is refused where it is typed", async () => {
  // A percentage with no number of days is a discount with no deadline.
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 1_000 }],
      earlyDiscountType: "percent",
      earlyDiscountValue: 200,
    }),
  });
  expect(res.status).toBe(400);
});

/**
 * The list as a spreadsheet, filtered the way the screen is.
 *
 * An export that ignored the filters would hand somebody the whole table when
 * they had asked for nine rows, with nothing on screen to say so — which is
 * the mistake the CRM's exports were fixed for, and worth not repeating.
 */
test("invoices export as a spreadsheet, honouring the filter", async () => {
  const only = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [
        {
          description: 'Fence, "the big one"',
          quantity: 2,
          unitPriceCents: 2_500,
        },
      ],
    }),
  });
  const { invoice } = (await only.json()) as {
    invoice: { id: string; number: string };
  };

  const res = await app.request(
    `http://localhost/api/invoices/export.csv?q=${encodeURIComponent(invoice.number)}`,
    { headers },
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/csv");
  expect(res.headers.get("content-disposition")).toContain("invoices.csv");

  const body = await res.text();
  const lines = body.trim().split("\r\n");
  expect(lines[0]).toContain("Number,Status,Customer");
  // The filter was a search for one number, so one row came back.
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain(invoice.number);
  // The customer by name, not a uuid nobody can read.
  expect(lines[1]).toContain("Acme Ltd");
  // 2 × 25.00 = 50.00, written the way a spreadsheet reads money.
  expect(lines[1]).toContain("50.00");
});

/**
 * A description with a comma and quotes in it.
 *
 * This is the whole reason the writer is shared rather than written per
 * module: a file that is silently wrong from one row down is found weeks later
 * by somebody whose phone-number column contains names.
 */
test("a quote export survives text that would break a naive writer", async () => {
  const made = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Anything", quantity: 1, unitPriceCents: 100 }],
      notes: 'He said "yes, do it"\nand then left',
    }),
  });
  expect(made.status).toBe(201);

  const res = await app.request("http://localhost/api/quotes/export.csv", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = await res.text();
  // Header plus one row per quote: no row was split by the newline in a note.
  const rows = body.trim().split("\r\n");
  expect(rows.length).toBeGreaterThan(1);
  expect(rows[0]).toContain("Valid until");
});

/**
 * Five drafts for one customer, sent as one invoice.
 *
 * The constraints are the feature. Each refusal below is a way to produce a
 * document nobody can reconcile: two claims for the same money, or a total
 * that adds euros to dollars.
 */
test("drafts for one customer merge into a single invoice", async () => {
  const draft = async (cents: number) => {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        status: "draft",
        lines: [{ description: "A visit", quantity: 1, unitPriceCents: cents }],
      }),
    });
    return ((await res.json()) as { invoice: { id: string; number: string } })
      .invoice;
  };

  const first = await draft(10_000);
  const second = await draft(25_000);

  const res = await app.request("http://localhost/api/invoices/consolidate", {
    method: "POST",
    headers,
    body: JSON.stringify({ invoiceIds: [first.id, second.id] }),
  });
  expect(res.status).toBe(201);
  const { invoice, mergedFrom } = (await res.json()) as {
    invoice: { id: string; subtotalCents: number; totalCents: number };
    mergedFrom: string[];
  };

  // The merged total is the exact sum of the sources, to the cent.
  expect(invoice.subtotalCents).toBe(35_000);
  expect(mergedFrom).toEqual([first.number, second.number]);

  // Each line still says which invoice it came from, so the customer's copy
  // reads as the several jobs it actually was.
  const lines = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  expect(lines).toHaveLength(2);
  expect(lines.map((l) => l.sourceNumber).sort()).toEqual(
    [first.number, second.number].sort(),
  );

  /**
   * And the sources are in the trash, not gone.
   *
   * Somebody merges the wrong five and wants to look. Soft delete is how every
   * other document leaves this module, and Restore already reads it.
   */
  const sources = await db
    .select()
    .from(schema.invoices)
    .where(inArray(schema.invoices.id, [first.id, second.id]));
  expect(sources.every((s) => s.deletedAt !== null)).toBe(true);
});

test("the merged document reads as the jobs it was made of", async () => {
  const draft = async (cents: number) => {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        status: "draft",
        lines: [{ description: "A visit", quantity: 1, unitPriceCents: cents }],
      }),
    });
    return ((await res.json()) as { invoice: { id: string; number: string } })
      .invoice;
  };
  const first = await draft(10_000);
  const second = await draft(25_000);

  const made = await app.request("http://localhost/api/invoices/consolidate", {
    method: "POST",
    headers,
    body: JSON.stringify({ invoiceIds: [first.id, second.id] }),
  });
  const { invoice } = (await made.json()) as { invoice: { id: string } };

  // Publish it, then read the page the customer opens.
  await app.request(`http://localhost/api/invoices/${invoice.id}/share`, {
    method: "POST",
    headers,
  });
  const [row] = await db
    .select({ shareToken: schema.invoices.shareToken })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  const page = await app.request(
    `http://localhost/share/invoice/${row?.shareToken}`,
  );
  const html = await page.text();

  // Each source is named, with its own subtotal under it.
  expect(html).toContain(first.number);
  expect(html).toContain(second.number);
  expect(html).toContain(`${first.number} subtotal`);
  expect(html).toContain(`${second.number} subtotal`);
});

test("an invoice that has been issued cannot be merged into another", async () => {
  const drafted = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      status: "draft",
      lines: [{ description: "A visit", quantity: 1, unitPriceCents: 1_000 }],
    }),
  });
  const a = ((await drafted.json()) as { invoice: { id: string } }).invoice;

  // This one is issued, so the customer already has a claim for that money.
  const issued = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "A visit", quantity: 1, unitPriceCents: 1_000 }],
    }),
  });
  const b = ((await issued.json()) as { invoice: { id: string } }).invoice;

  const res = await app.request("http://localhost/api/invoices/consolidate", {
    method: "POST",
    headers,
    body: JSON.stringify({ invoiceIds: [a.id, b.id] }),
  });
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toContain("issued");
});

test("drafts in different currencies are refused rather than added up", async () => {
  // Both currencies need a rate, or the refusal under test never gets reached:
  // an invoice in a currency nobody has priced is refused at creation.
  const when = new Date();
  when.setDate(when.getDate() - 1);
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "EUR",
    rateMicro: 1_100_000,
    asOf: when,
  });

  const make = async (currency: string) => {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        status: "draft",
        currency,
        lines: [
          { description: "A visit", quantity: 1, unitPriceCents: 40_000 },
        ],
      }),
    });
    return ((await res.json()) as { invoice: { id: string } }).invoice;
  };

  const usd = await make("USD");
  const eur = await make("EUR");
  const res = await app.request("http://localhost/api/invoices/consolidate", {
    method: "POST",
    headers,
    body: JSON.stringify({ invoiceIds: [usd.id, eur.id] }),
  });
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toContain("currency");

  await db
    .delete(schema.exchangeRates)
    .where(eq(schema.exchangeRates.organizationId, orgId));
});

/**
 * A merged foreign-currency invoice keeps what that currency is worth.
 *
 * `rateMicro` was never written, so the column default stood and every merged
 * document was 1:1 — a euro merge put euro cents into dollar books the moment
 * somebody issued it, unattended, with nothing downstream to question it. The
 * same field `copyInvoice` had already been caught dropping.
 */
test("a merged invoice carries the rate its currency was worth", async () => {
  const when = new Date();
  when.setDate(when.getDate() - 1);
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "EUR",
    rateMicro: 1_100_000,
    asOf: when,
  });

  const make = async () => {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        status: "draft",
        currency: "EUR",
        lines: [
          { description: "A visit", quantity: 1, unitPriceCents: 40_000 },
        ],
      }),
    });
    return ((await res.json()) as { invoice: { id: string } }).invoice;
  };

  const first = await make();
  const second = await make();
  const merged = await app.request(
    "http://localhost/api/invoices/consolidate",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ invoiceIds: [first.id, second.id] }),
    },
  );
  expect(merged.status).toBe(201);
  const { invoice } = (await merged.json()) as {
    invoice: { id: string; currency: string; rateMicro: number };
  };
  expect(invoice.currency).toBe("EUR");
  expect(invoice.rateMicro).toBe(1_100_000);

  await db
    .delete(schema.exchangeRates)
    .where(eq(schema.exchangeRates.organizationId, orgId));
});

test("merging needs more than one draft to merge", async () => {
  const res = await app.request("http://localhost/api/invoices/consolidate", {
    method: "POST",
    headers,
    body: JSON.stringify({ invoiceIds: [] }),
  });
  expect(res.status).toBe(400);
});

/**
 * The CRM's tags, on an invoice.
 *
 * One list of labels for the whole platform, not a second one in this module —
 * otherwise renaming "Chase this" leaves half the records saying the old thing.
 */
test("an invoice wears the CRM's tags, and the list can be narrowed to one", async () => {
  const [tag] = await db
    .insert(schema.tags)
    .values({
      organizationId: orgId,
      name: `Chase ${suffix}`,
      color: "#ff0000",
    })
    .returning();
  if (!tag) throw new Error("could not create the tag");

  const made = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 4_200 }],
    }),
  });
  const { invoice } = (await made.json()) as { invoice: { id: string } };

  const attached = await app.request(
    `http://localhost/api/invoices/${invoice.id}/tags`,
    { method: "POST", headers, body: JSON.stringify({ tagId: tag.id }) },
  );
  expect(attached.status).toBe(201);

  // Twice is somebody clicking twice, not an error, and not a second label.
  const again = await app.request(
    `http://localhost/api/invoices/${invoice.id}/tags`,
    { method: "POST", headers, body: JSON.stringify({ tagId: tag.id }) },
  );
  expect(again.status).toBe(200);

  const listed = await app.request(
    `http://localhost/api/invoices?tagId=${tag.id}`,
    { headers },
  );
  const { invoices } = (await listed.json()) as {
    invoices: { id: string; tags: { id: string; name: string }[] }[];
  };
  expect(invoices).toHaveLength(1);
  expect(invoices[0]?.id).toBe(invoice.id);
  expect(invoices[0]?.tags[0]?.id).toBe(tag.id);

  // And off again.
  const removed = await app.request(
    `http://localhost/api/invoices/${invoice.id}/tags/${tag.id}`,
    { method: "DELETE", headers },
  );
  expect(removed.status).toBe(204);
  const after = await app.request(
    `http://localhost/api/invoices?tagId=${tag.id}`,
    { headers },
  );
  expect(
    ((await after.json()) as { invoices: unknown[] }).invoices,
  ).toHaveLength(0);

  await db.delete(schema.tags).where(eq(schema.tags.id, tag.id));
});

/**
 * A guessed tag id must not label another business's document.
 *
 * The CRM's own routes check this on the way in and on the way out; these have
 * to as well, or the check is only as good as the least careful caller.
 */
test("a tag from another organization cannot be attached", async () => {
  const [foreign] = await db
    .insert(schema.tags)
    .values({
      organizationId: `someone-else-${suffix}`,
      name: "Theirs",
      color: "#00ff00",
    })
    .returning();
  if (!foreign) throw new Error("could not create the foreign tag");

  const made = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 100 }],
    }),
  });
  const { invoice } = (await made.json()) as { invoice: { id: string } };

  const res = await app.request(
    `http://localhost/api/invoices/${invoice.id}/tags`,
    { method: "POST", headers, body: JSON.stringify({ tagId: foreign.id }) },
  );
  expect(res.status).toBe(404);

  await db.delete(schema.tags).where(eq(schema.tags.id, foreign.id));
});

/**
 * A foreign invoice reaches the books in the currency the books are kept in.
 *
 * The purchase side has converted since multi-currency shipped; this side did
 * not, so an invoice raised in euros posted its euro cents as though they were
 * dollars. A plausible, wrong number that nothing downstream would question —
 * the exact failure the ledger exists to prevent.
 */
test("an invoice in another currency posts at the rate, not at face value", async () => {
  // 1 EUR = 1.10 of the books' currency, recorded yesterday.
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "EUR",
    rateMicro: 1_100_000,
    asOf: yesterday,
  });

  const made = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "EUR",
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 100_000 }],
    }),
  });
  expect(made.status).toBe(201);
  const { invoice } = (await made.json()) as {
    invoice: { id: string; totalCents: number; rateMicro: number };
  };

  // The document still says what the customer owes, in their currency.
  expect(invoice.totalCents).toBe(100_000);
  expect(invoice.rateMicro).toBe(1_100_000);

  // The ledger says what it is worth here: 1000.00 EUR at 1.10 = 1100.00.
  const lines = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(eq(schema.journalEntries.source, `invoice:${invoice.id}`));
  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = lines.reduce((sum, l) => sum + l.creditCents, 0);
  expect(debits).toBe(110_000);
  // And it balances, which is the thing that must never stop being true.
  expect(credits).toBe(debits);

  await db
    .delete(schema.exchangeRates)
    .where(eq(schema.exchangeRates.organizationId, orgId));
});

/**
 * No rate is a refusal, not a guess.
 *
 * Posting a foreign invoice at 1:1 because nobody set a rate is how a wrong
 * number gets into the books wearing the shape of a right one.
 */
test("an invoice in a currency with no rate is refused", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "JPY",
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 100_000 }],
    }),
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("JPY");
});

/**
 * A foreign invoice paid after the rate has moved.
 *
 * Receivable was recorded at the rate the day the invoice was raised, so it
 * has to clear at that rate or the debt never fully leaves the balance sheet.
 * The cash that arrived is worth what it is worth today. The gap between them
 * is neither income the business earned nor a cost it chose — it is currency,
 * and it belongs in its own account.
 *
 * The purchase side has done this since multi-currency shipped. The sales side
 * had no answer at all, which meant cash was recorded at a rate it was never
 * received at.
 */
test("currency movement between raising and paying lands in its own account", async () => {
  const issued = new Date();
  issued.setDate(issued.getDate() - 30);
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "GBP",
    rateMicro: 1_200_000,
    asOf: issued,
  });

  const made = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "GBP",
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 100_000 }],
    }),
  });
  expect(made.status).toBe(201);
  const { invoice } = (await made.json()) as {
    invoice: { id: string; rateMicro: number };
  };
  expect(invoice.rateMicro).toBe(1_200_000);

  // The pound is worth more by the time they pay.
  const paidOn = new Date();
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "GBP",
    rateMicro: 1_300_000,
    asOf: paidOn,
  });

  const paid = await app.request(
    `http://localhost/api/invoices/${invoice.id}/payments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        amountCents: 100_000,
        receivedAt: paidOn.toISOString(),
      }),
    },
  );
  expect(paid.status).toBe(201);
  const settled = (await paid.json()) as { balanceDue: number };
  // The customer owed 1000.00 GBP and paid it: nothing is left.
  expect(settled.balanceDue).toBe(0);

  const lines = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
      accountId: schema.journalLines.accountId,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(
      eq(
        schema.journalEntries.memo,
        `Payment for ${
          (
            await db
              .select({ number: schema.invoices.number })
              .from(schema.invoices)
              .where(eq(schema.invoices.id, invoice.id))
          )[0]?.number
        }`,
      ),
    );

  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = lines.reduce((sum, l) => sum + l.creditCents, 0);
  // Cash came in at 1.30 — 130,000 — and receivable clears at 1.20 — 120,000.
  expect(debits).toBe(130_000);
  // Which only balances because the 10,000 difference went somewhere.
  expect(credits).toBe(debits);
  expect(lines.length).toBeGreaterThan(2);

  await db
    .delete(schema.exchangeRates)
    .where(eq(schema.exchangeRates.organizationId, orgId));
});

/**
 * The lists the invoice form offers.
 *
 * Payment terms and units were free-text boxes, which is how one business ends
 * up with "hour", "hours", "hr" and "Hrs" across four invoices, and with terms
 * saying thirty days beside a due date somebody set to next Tuesday.
 */
test("terms and units come with sensible defaults and can be replaced", async () => {
  const first = await app.request("http://localhost/api/invoicing/settings", {
    headers,
  });
  const before = (await first.json()) as {
    settings: {
      paymentTermOptions: { label: string; days: number }[];
      units: string[];
    };
  };
  // An instance that has never opened the settings screen still has to offer
  // something on the form.
  expect(before.settings.paymentTermOptions).toContainEqual({
    label: "Net 30",
    days: 30,
  });
  expect(before.settings.units).toContain("hour");

  const saved = await app.request("http://localhost/api/invoicing/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      ...before.settings,
      paymentTermOptions: [
        { label: "On the day", days: 0 },
        { label: "Rubbish", days: 999 },
        { label: "", days: 5 },
      ],
      units: ["cubic yard", " Cubic Yard ", "", "load"],
    }),
  });
  expect(saved.status).toBe(200);
  const after = (await saved.json()) as typeof before;

  // 999 days is a typo, not a policy, and a term with no name cannot be
  // chosen from a list.
  expect(after.settings.paymentTermOptions).toEqual([
    { label: "On the day", days: 0 },
  ]);
  // "cubic yard" and "Cubic Yard" are one unit.
  expect(after.settings.units).toEqual(["cubic yard", "load"]);
});

/**
 * A quote that becomes a deposit and two stages.
 *
 * The arrangement is ordinary and the alternative is raising the deposit by
 * hand and remembering the rest, which is how a stage goes unbilled. What has
 * to hold: the invoices add up to the quote exactly, each carries its own
 * correctly-banded tax, and none of it reaches the books until it is issued.
 */
test("a quote splits into instalments that add back up to it", async () => {
  const { tax } = (await (
    await app.request("http://localhost/api/invoicing/taxes", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Instalment VAT", rateBp: 2000 }),
    })
  ).json()) as { tax: { id: string } };

  // Two lines, one taxed and one not, so the split has to handle both.
  const made = (await (
    await app.request("http://localhost/api/quotes", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        lines: [
          {
            description: "Taxed work",
            quantity: 1,
            unitPrice: 10_001,
            taxDefinitionId: tax.id,
          },
          { description: "Untaxed work", quantity: 1, unitPrice: 5_000 },
        ],
      }),
    })
  ).json()) as { quote: { id: string; totalCents: number } };

  const res = await app.request(
    `http://localhost/api/quotes/${made.quote.id}/convert`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        instalments: [
          { shareBp: 3334, dueInDays: 0 },
          { shareBp: 3333, dueInDays: 30 },
          { shareBp: 3333, dueInDays: 60 },
        ],
      }),
    },
  );
  expect(res.status).toBe(201);
  const { invoices } = (await res.json()) as {
    invoices: {
      id: string;
      status: string;
      totalCents: number;
      subtotalCents: number;
      taxCents: number;
      dueDate: string;
    }[];
  };
  expect(invoices).toHaveLength(3);

  // Not a penny more or less than the quote. Thirds of an odd number are
  // exactly where a naive split loses one.
  const summed = invoices.reduce((sum, i) => sum + i.totalCents, 0);
  expect(summed).toBe(made.quote.totalCents);

  // Drafts. An instalment due in sixty days is not money owed yet, and
  // issuing it now would put the revenue in this month's books.
  expect(invoices.every((i) => i.status === "draft")).toBe(true);

  // Each one's tax is its own share, banded, and the lines agree with it.
  for (const instalment of invoices) {
    const bands = await db
      .select()
      .from(schema.documentTaxes)
      .where(
        and(
          eq(schema.documentTaxes.documentType, "invoice"),
          eq(schema.documentTaxes.documentId, instalment.id),
        ),
      );
    const banded = bands.reduce((sum, b) => sum + b.taxCents, 0);
    expect(banded).toBe(instalment.taxCents);

    const lines = await db
      .select()
      .from(schema.invoiceLines)
      .where(eq(schema.invoiceLines.invoiceId, instalment.id));
    // One line per band that has anything in it: taxed and untaxed.
    expect(lines).toHaveLength(2);
    expect(lines.reduce((sum, l) => sum + l.unitPriceCents, 0)).toBe(
      instalment.subtotalCents,
    );
  }

  // And it cannot be split a second time.
  const again = await app.request(
    `http://localhost/api/quotes/${made.quote.id}/convert`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        instalments: [
          { shareBp: 5000, dueInDays: 0 },
          { shareBp: 5000, dueInDays: 30 },
        ],
      }),
    },
  );
  expect(again.status).toBe(400);
});

test("instalments that do not add up to the whole are refused", async () => {
  const made = (await (
    await app.request("http://localhost/api/quotes", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        lines: [{ description: "Work", quantity: 1, unitPrice: 20_000 }],
      }),
    })
  ).json()) as { quote: { id: string } };

  const res = await app.request(
    `http://localhost/api/quotes/${made.quote.id}/convert`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        instalments: [
          { shareBp: 5000, dueInDays: 0 },
          { shareBp: 4000, dueInDays: 30 },
        ],
      }),
    },
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "add up to the whole quote",
  );

  // Refused means nothing happened: the quote is still convertible.
  const single = await app.request(
    `http://localhost/api/quotes/${made.quote.id}/convert`,
    { method: "POST", headers },
  );
  expect(single.status).toBe(201);
});

/**
 * Invoices that were issued before today.
 *
 * A business adopting Sentrello in June has invoices from January to put in.
 * Without a date of their own every one of them lands dated today, which
 * throws out the profit and loss, the tax summary and every report that groups
 * by month — the books are supposed to say when something happened.
 */
test("an invoice can be entered with the date it was actually issued", async () => {
  // Ten weeks back, which is the shape of the problem: a business adopting
  // mid-year entering what it billed before it arrived.
  const then = new Date(Date.now() - 70 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      issueDate: then,
      lines: [
        {
          description: "Work done ten weeks ago",
          quantity: 1,
          unitPrice: 50_000,
        },
      ],
    }),
  });
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as { invoice: { id: string } };

  const [row] = await db
    .select({ issueDate: schema.invoices.issueDate })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(row?.issueDate.toISOString().slice(0, 10)).toBe(then);
});

test("an invoice cannot be issued in the future", async () => {
  // It would sit outside every aging bucket while counting as income.
  const next = new Date(Date.now() + 30 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      issueDate: next,
      lines: [
        { description: "Work not yet done", quantity: 1, unitPrice: 1000 },
      ],
    }),
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("future");
});

test("an invoice with no date given is dated today, as it always was", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [{ description: "Work done today", quantity: 1, unitPrice: 1000 }],
    }),
  });
  const { invoice } = (await res.json()) as { invoice: { id: string } };
  const [row] = await db
    .select({ issueDate: schema.invoices.issueDate })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(row?.issueDate.toISOString().slice(0, 10)).toBe(
    new Date().toISOString().slice(0, 10),
  );
});

test("a deal becomes a quote, carrying its customer, name and value", async () => {
  const [deal] = await db
    .insert(schema.deals)
    .values({
      organizationId: orgId,
      name: "Rewire the top floor",
      description: "Two circuits and a new consumer unit",
      amountCents: 240_000,
      contactIds: [contactId],
    })
    .returning();
  if (!deal) throw new Error("could not create the deal");

  const res = await app.request(`http://localhost/api/deals/${deal.id}/quote`, {
    method: "POST",
    headers,
  });
  expect(res.status).toBe(201);
  const { quote } = (await res.json()) as {
    quote: {
      id: string;
      contactId: string;
      dealId: string;
      totalCents: number;
      notes: string;
    };
  };

  // The three things a business would otherwise retype, and the three chances
  // to send a quote that does not match what was discussed.
  expect(quote.contactId).toBe(contactId);
  expect(quote.totalCents).toBe(240_000);
  expect(quote.notes).toBe("Two circuits and a new consumer unit");
  // So the deal can show what was quoted against it.
  expect(quote.dealId).toBe(deal.id);

  const lines = await db
    .select()
    .from(schema.quoteLines)
    .where(eq(schema.quoteLines.quoteId, quote.id));
  expect(lines).toHaveLength(1);
  expect(lines[0]?.description).toBe("Rewire the top floor");

  // It is a real quote, not a row that looks like one: it converts.
  const converted = await app.request(
    `http://localhost/api/quotes/${quote.id}/convert`,
    { method: "POST", headers, body: "{}" },
  );
  expect(converted.status).toBe(201);

  await db.delete(schema.deals).where(eq(schema.deals.id, deal.id));
});

test("a deal with nobody on it is refused rather than quoted to nobody", async () => {
  // A quote with no customer cannot be sent, shared or converted, and finding
  // that out after it is raised is worse than being told now.
  const [deal] = await db
    .insert(schema.deals)
    .values({
      organizationId: orgId,
      name: "Nobody's job",
      amountCents: 1000,
      contactIds: [],
    })
    .returning();
  if (!deal) throw new Error("could not create the deal");

  const res = await app.request(`http://localhost/api/deals/${deal.id}/quote`, {
    method: "POST",
    headers,
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("nobody");

  await db.delete(schema.deals).where(eq(schema.deals.id, deal.id));
});

test("another business's deal cannot be quoted", async () => {
  const [theirs] = await db
    .insert(schema.deals)
    .values({
      organizationId: `other-${suffix}`,
      name: "Not yours",
      amountCents: 5000,
      contactIds: [contactId],
    })
    .returning();
  if (!theirs) throw new Error("could not create the deal");

  const res = await app.request(
    `http://localhost/api/deals/${theirs.id}/quote`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(404);

  await db.delete(schema.deals).where(eq(schema.deals.id, theirs.id));
});

test("a quote can be read on its own, and changed after it was raised", async () => {
  // Neither was possible: there was no route for one quote, so the number in
  // the list was styled as a link and did nothing, and a customer asking to
  // drop a line meant deleting the quote and starting again — losing its
  // number and its share link.
  const made = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [
        { description: "Survey", quantityMilli: 1000, unitPriceCents: 40_000 },
        {
          description: "Second unit",
          quantityMilli: 1000,
          unitPriceCents: 60_000,
        },
      ],
    }),
  });
  expect(made.status).toBe(201);
  const { quote } = (await made.json()) as {
    quote: { id: string; totalCents: number };
  };
  expect(quote.totalCents).toBe(100_000);

  const read = await app.request(`http://localhost/api/quotes/${quote.id}`, {
    headers,
  });
  expect(read.status).toBe(200);
  const detail = (await read.json()) as {
    quote: { id: string };
    lines: { description: string }[];
    contact: { id: string } | null;
  };
  expect(detail.lines.map((l) => l.description)).toEqual([
    "Survey",
    "Second unit",
  ]);
  expect(detail.contact?.id).toBe(contactId);

  // "Drop the second unit."
  const edited = await app.request(`http://localhost/api/quotes/${quote.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      notes: "Revised after the site visit",
      lines: [
        { description: "Survey", quantityMilli: 1000, unitPriceCents: 40_000 },
      ],
    }),
  });
  expect(edited.status).toBe(200);

  const after = (await (
    await app.request(`http://localhost/api/quotes/${quote.id}`, { headers })
  ).json()) as {
    quote: { totalCents: number; notes: string; number: string };
    lines: { description: string }[];
  };
  // The total is recomputed from the lines, not trusted from the caller.
  expect(after.quote.totalCents).toBe(40_000);
  expect(after.lines.map((l) => l.description)).toEqual(["Survey"]);
  expect(after.quote.notes).toBe("Revised after the site visit");
});

test("a quote that has become an invoice can no longer be changed", async () => {
  // The invoice's lines were copied from these. Editing them afterwards would
  // leave two documents disagreeing about what was agreed, and the invoice is
  // the one that posted to the ledger.
  const made = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [
        {
          description: "Agreed work",
          quantityMilli: 1000,
          unitPriceCents: 25_000,
        },
      ],
    }),
  });
  const { quote } = (await made.json()) as { quote: { id: string } };

  const converted = await app.request(
    `http://localhost/api/quotes/${quote.id}/convert`,
    { method: "POST", headers, body: "{}" },
  );
  expect(converted.status).toBe(201);

  const refused = await app.request(`http://localhost/api/quotes/${quote.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      lines: [
        {
          description: "Something else",
          quantityMilli: 1000,
          unitPriceCents: 1,
        },
      ],
    }),
  });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: string }).error).toContain(
    "invoice",
  );

  // And nothing moved.
  const after = (await (
    await app.request(`http://localhost/api/quotes/${quote.id}`, { headers })
  ).json()) as { quote: { totalCents: number } };
  expect(after.quote.totalCents).toBe(25_000);
});

test("another business's quote can be neither read nor changed", async () => {
  const [theirs] = await db
    .insert(schema.quotes)
    .values({
      organizationId: `other-${suffix}`,
      number: `QUO-OTHER-${suffix}`,
      totalCents: 5000,
    })
    .returning();
  if (!theirs) throw new Error("could not create the quote");

  expect(
    (await app.request(`http://localhost/api/quotes/${theirs.id}`, { headers }))
      .status,
  ).toBe(404);
  expect(
    (
      await app.request(`http://localhost/api/quotes/${theirs.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ notes: "mine now" }),
      })
    ).status,
  ).toBe(404);

  await db.delete(schema.quotes).where(eq(schema.quotes.id, theirs.id));
});

test("a draft invoice is edited, and an issued one is refused", async () => {
  // The Edit action on a draft had existed in the menu since the screen was
  // written and did nothing: the form opened blank under the heading "Edit
  // invoice", and saving raised a *second* invoice.
  const made = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      // `status: "draft"` is what makes one; without it an invoice is issued
      // on creation and posts to the ledger immediately.
      status: "draft",
      contactId,
      lines: [
        {
          description: "First go",
          quantityMilli: 1000,
          unitPriceCents: 30_000,
        },
      ],
    }),
  });
  expect(made.status).toBe(201);
  const { invoice } = (await made.json()) as {
    invoice: { id: string; status: string };
  };
  expect(invoice.status).toBe("draft");

  const edited = await app.request(
    `http://localhost/api/invoices/${invoice.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        lines: [
          {
            description: "Corrected",
            quantityMilli: 2000,
            unitPriceCents: 30_000,
          },
        ],
      }),
    },
  );
  expect(edited.status).toBe(200);

  const after = (await (
    await app.request(`http://localhost/api/invoices/${invoice.id}`, {
      headers,
    })
  ).json()) as {
    invoice: { totalCents: number };
    lines: { description: string }[];
  };
  expect(after.lines.map((l) => l.description)).toEqual(["Corrected"]);
  expect(after.invoice.totalCents).toBe(60_000);

  // And no second invoice appeared. The old path POSTed, so editing a draft
  // raised another one and left the original untouched.
  const mine = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.totalCents, 60_000),
      ),
    );
  expect(mine).toHaveLength(1);

  // Issuing posts to the ledger. After that the lines are what the books say.
  const issued = await app.request(
    `http://localhost/api/invoices/${invoice.id}/issue`,
    { method: "POST", headers, body: "{}" },
  );
  expect(issued.status).toBeLessThan(400);

  const refused = await app.request(
    `http://localhost/api/invoices/${invoice.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        lines: [
          { description: "Sneaky", quantityMilli: 1000, unitPriceCents: 1 },
        ],
      }),
    },
  );
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: string }).error).toContain(
    "credit note",
  );

  const untouched = (await (
    await app.request(`http://localhost/api/invoices/${invoice.id}`, {
      headers,
    })
  ).json()) as { invoice: { totalCents: number } };
  expect(untouched.invoice.totalCents).toBe(60_000);
});

/**
 * The screen is told about the offer, and told the same thing the route is.
 *
 * The discount could be set on an invoice and never taken: the payment form
 * had no way to say the customer paid early, so a business offering 2/10
 * net 30 either lost the discount or was short-paid and left showing a
 * balance nobody owed. The control that fixes that needs to know whether the
 * window is open — and if it worked that out in the browser there would be
 * two clocks and two implementations of "within ten days", so the answer
 * comes from the same helper the route uses.
 */
test("the invoice a screen reads carries its early-payment terms", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 50_000 }],
      earlyDiscountType: "percent",
      earlyDiscountValue: 200,
      earlyDiscountDays: 10,
    }),
  });
  const { invoice } = (await created.json()) as { invoice: { id: string } };

  const detail = await app.request(
    `http://localhost/api/invoices/${invoice.id}`,
    { headers },
  );
  expect(detail.status).toBe(200);
  const read = (await detail.json()) as {
    earlyPayment: {
      deadline: string | null;
      savingCents: number;
      discountedTotalCents: number;
      open: boolean;
    };
    earlyDiscountTakenCents: number;
  };

  expect(read.earlyPayment.deadline).toBeTruthy();
  expect(read.earlyPayment.open).toBe(true);
  // 2% of 500.00.
  expect(read.earlyPayment.savingCents).toBe(1_000);
  expect(read.earlyPayment.discountedTotalCents).toBe(49_000);
  expect(read.earlyDiscountTakenCents).toBe(0);
});

test("an invoice offering nothing says so rather than a zero saving", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 20_000 }],
    }),
  });
  const { invoice } = (await created.json()) as { invoice: { id: string } };

  const detail = await app.request(
    `http://localhost/api/invoices/${invoice.id}`,
    { headers },
  );
  const read = (await detail.json()) as {
    earlyPayment: { deadline: string | null; open: boolean };
  };
  // No deadline is what the screen keys on: an offer with no deadline is no
  // offer, and a checkbox saying "take 0.00 off" is worse than none.
  expect(read.earlyPayment.deadline).toBeNull();
  expect(read.earlyPayment.open).toBe(false);
});

/**
 * The early-payment discount, walked from the screen to the books.
 *
 * The route was tested and the numbers were right; nothing checked that the
 * *ledger* came out balanced when a discount is taken, and nothing walked the
 * path a person actually takes — read the invoice, see the offer, pay the
 * discounted total, and have the books agree afterwards.
 *
 * A discount that settles an invoice without recording where the money went
 * would pass every test above this one: the invoice says paid, the balance
 * says nought, and the accounts are quietly short by the saving.
 */
test("taking the discount settles the invoice and balances the books", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 100_000 }],
      earlyDiscountType: "percent",
      earlyDiscountValue: 250,
      earlyDiscountDays: 10,
    }),
  });
  const { invoice } = (await created.json()) as {
    invoice: { id: string; number: string };
  };

  // 1. What the screen reads before it draws the offer.
  const detail = await app.request(
    `http://localhost/api/invoices/${invoice.id}`,
    { headers },
  );
  const read = (await detail.json()) as {
    earlyPayment: {
      open: boolean;
      savingCents: number;
      discountedTotalCents: number;
    };
  };
  expect(read.earlyPayment.open).toBe(true);
  expect(read.earlyPayment.savingCents).toBe(2_500);
  expect(read.earlyPayment.discountedTotalCents).toBe(97_500);

  // 2. Paying exactly what the box fills in when the offer is accepted.
  const paid = await app.request(
    `http://localhost/api/invoices/${invoice.id}/payments`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        amountCents: read.earlyPayment.discountedTotalCents,
        applyEarlyDiscount: true,
      }),
    },
  );
  expect(paid.status).toBe(201);
  const settled = (await paid.json()) as {
    status: string;
    balanceDue: number;
    payment: { id: string };
  };
  expect(settled.status).toBe("paid");
  expect(settled.balanceDue).toBe(0);

  // 3. And the books. Every financial event posts a balanced entry, and the
  //    saving has to appear as its own posting rather than vanishing.
  const [entry] = await db
    .select()
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `payment:${settled.payment.id}`),
      ),
    );
  expect(entry).toBeTruthy();
  if (!entry) throw new Error("no journal entry for the payment");
  expect(entry.memo).toContain("less early-payment discount");

  const lines = await db
    .select()
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, entry.id));

  const debits = lines.reduce((n, l) => n + l.debitCents, 0);
  const credits = lines.reduce((n, l) => n + l.creditCents, 0);
  expect(debits).toBe(credits);
  // Cash for what actually arrived, the saving written off as a discount, and
  // the whole invoice cleared from what customers owe.
  expect(debits).toBe(100_000);
  expect(lines.some((l) => l.debitCents === 97_500)).toBe(true);
  expect(lines.some((l) => l.debitCents === 2_500)).toBe(true);

  /*
   * Receivables are cleared in two postings, not one — 97,500 against the
   * payment and 2,500 against the discount — so what matters is the total
   * credited to the account, not a single line of it. Asserting one 100,000
   * line failed here first, and the assertion was wrong rather than the code:
   * two credits to one account is ordinary double-entry.
   */
  const creditedTo = new Map<string, number>();
  for (const line of lines) {
    if (line.creditCents > 0) {
      creditedTo.set(
        line.accountId,
        (creditedTo.get(line.accountId) ?? 0) + line.creditCents,
      );
    }
  }
  expect([...creditedTo.values()]).toContain(100_000);
});

/**
 * A contact id from another organization, tried at every door it used to fit
 * through.
 *
 * Naming a contact is naming who a document reads out and mails, so an
 * unverified id here was a cross-tenant read of another business's customer
 * — and, on send, an email to them. Every write path that takes a contact id
 * from the body has to answer 404, the same answer any other record that is
 * not yours gets.
 */
test("a document can never name another organization's contact", async () => {
  const [stranger] = await db
    .insert(schema.contacts)
    .values({
      organizationId: `intruder-target-${suffix}`,
      name: "Somebody Else's Customer",
      email: `stranger-${suffix}@example.test`,
    })
    .returning();
  if (!stranger) throw new Error("could not create the foreign contact");

  const invoiceBody = (extra: Record<string, unknown>) =>
    JSON.stringify({
      currency: "USD",
      lines: [{ description: "Work", quantity: 1, unitPrice: 100 }],
      ...extra,
    });

  // POST /api/invoices
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: invoiceBody({ contactId: stranger.id }),
  });
  expect(created.status).toBe(404);

  // PATCH /api/invoices/:id, moving an honest draft onto the stranger
  const honestRes = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: invoiceBody({ contactId, status: "draft" }),
  });
  expect(honestRes.status).toBe(201);
  const honest = (await honestRes.json()) as { invoice: { id: string } };
  const patched = await app.request(
    `http://localhost/api/invoices/${honest.invoice.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ contactId: stranger.id }),
    },
  );
  expect(patched.status).toBe(404);

  // POST /api/quotes
  const quoted = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: invoiceBody({ contactId: stranger.id }),
  });
  expect(quoted.status).toBe(404);

  // PATCH /api/quotes/:id
  const ownQuote = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: invoiceBody({ contactId }),
  });
  const { quote } = (await ownQuote.json()) as { quote: { id: string } };
  const quotePatched = await app.request(
    `http://localhost/api/quotes/${quote.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ contactId: stranger.id }),
    },
  );
  expect(quotePatched.status).toBe(404);

  // POST /api/invoices/consolidate, naming the stranger as the merge target
  const draft = async () => {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: invoiceBody({ contactId, status: "draft" }),
    });
    return ((await res.json()) as { invoice: { id: string } }).invoice;
  };
  const one = await draft();
  const two = await draft();
  const merged = await app.request(
    "http://localhost/api/invoices/consolidate",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        invoiceIds: [one.id, two.id],
        contactId: stranger.id,
      }),
    },
  );
  expect(merged.status).toBe(404);

  // And nothing above wrote the stranger onto anything of ours.
  const carrying = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.contactId, stranger.id));
  expect(carrying.length).toBe(0);

  await db.delete(schema.contacts).where(eq(schema.contacts.id, stranger.id));
});

/**
 * The whole chain, end to end.
 *
 * The write paths refusing is not enough on its own: a row written before
 * they did can already carry a foreign contact id. So the row is planted
 * directly, the way a pre-fix database would hold it, and the reads have to
 * stay shut — the detail screen must not read the stranger out, and send
 * must not mail them.
 */
test("a foreign contact id already on an invoice is never read out or mailed", async () => {
  const [stranger] = await db
    .insert(schema.contacts)
    .values({
      organizationId: `intruder-target-${suffix}`,
      name: "Somebody Else's Customer",
      email: `stranger-chain-${suffix}@example.test`,
    })
    .returning();
  if (!stranger) throw new Error("could not create the foreign contact");

  // The bad row, as a pre-fix write path would have left it.
  const [poisoned] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: stranger.id,
      number: `INV-CHAIN-${suffix}`,
      status: "open",
      currency: "USD",
      subtotalCents: 1000,
      taxCents: 0,
      totalCents: 1000,
    })
    .returning();
  if (!poisoned) throw new Error("could not plant the invoice");

  // The read: the invoice is ours, the contact is not, and the response
  // says nothing about them.
  const read = await app.request(
    `http://localhost/api/invoices/${poisoned.id}`,
    { headers },
  );
  expect(read.status).toBe(200);
  const detail = (await read.json()) as { contact: unknown };
  expect(detail.contact).toBeNull();

  // The send: refused for want of a customer, not delivered to a stranger.
  const sent = await app.request(
    `http://localhost/api/invoices/${poisoned.id}/send`,
    { method: "POST", headers },
  );
  expect(sent.status).toBe(400);

  // Sending mints the customer's portal token first; the stranger must not
  // have been touched at all.
  const [after] = await db
    .select({ portalToken: schema.contacts.portalToken })
    .from(schema.contacts)
    .where(eq(schema.contacts.id, stranger.id));
  expect(after?.portalToken ?? null).toBeNull();

  await db.delete(schema.invoices).where(eq(schema.invoices.id, poisoned.id));
  await db.delete(schema.contacts).where(eq(schema.contacts.id, stranger.id));
});

test("a billable item can never name another organization's tax rate", async () => {
  const [foreignRate] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: `intruder-target-${suffix}`,
      name: "Their VAT",
      rateBp: 2000,
    })
    .returning();
  if (!foreignRate) throw new Error("could not create the foreign rate");

  const made = await app.request("http://localhost/api/invoicing/items", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Mispriced widget",
      unitPriceCents: 100,
      taxDefinitionId: foreignRate.id,
    }),
  });
  expect(made.status).toBe(404);

  await db
    .delete(schema.taxDefinitions)
    .where(eq(schema.taxDefinitions.id, foreignRate.id));
});

/**
 * A retired rate is not chosen for a catalogue item, and an item already on
 * one keeps it.
 *
 * The line editor refuses a retired rate on new work, and the items routes
 * took one by id: an item made or re-pointed through a stale screen or the
 * API handed the old rate to every new line drawn from it.
 */
test("an item cannot be put on a retired rate, but keeps the one it has", async () => {
  const [current, retired] = await db
    .insert(schema.taxDefinitions)
    .values([
      { organizationId: orgId, name: `Current ${suffix}`, rateBp: 2000 },
      {
        organizationId: orgId,
        name: `Old rate ${suffix}`,
        rateBp: 1750,
        active: false,
      },
    ])
    .returning();
  if (!current || !retired) throw new Error("could not create the rates");
  const send = (path: string, method: string, body: unknown) =>
    app.request(`http://localhost/api/invoicing/items${path}`, {
      method,
      headers,
      body: JSON.stringify(body),
    });

  let itemId: string | undefined;
  try {
    const refused = await send("", "POST", {
      name: "Widget on the old rate",
      unitPriceCents: 100,
      taxDefinitionId: retired.id,
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain(
      "has been retired",
    );

    const made = await send("", "POST", {
      name: "Widget",
      unitPriceCents: 100,
      taxDefinitionId: current.id,
    });
    expect(made.status).toBe(201);
    const { item } = (await made.json()) as { item: { id: string } };
    itemId = item.id;
    // Moving it onto the retired rate is choosing it, and is refused.
    const moved = await send(`/${item.id}`, "PATCH", {
      taxDefinitionId: retired.id,
    });
    expect(moved.status).toBe(400);

    // An item that was on the rate before it was retired keeps it through an
    // edit that sends the form back whole.
    await db
      .update(schema.billableItems)
      .set({ taxDefinitionId: retired.id })
      .where(eq(schema.billableItems.id, item.id));
    const kept = await send(`/${item.id}`, "PATCH", {
      unitPriceCents: 150,
      taxDefinitionId: retired.id,
    });
    expect(kept.status).toBe(200);
    const after = (await kept.json()) as {
      item: { unitPriceCents: number; taxDefinitionId: string };
    };
    expect(after.item.unitPriceCents).toBe(150);
    expect(after.item.taxDefinitionId).toBe(retired.id);
  } finally {
    if (itemId) {
      await db
        .delete(schema.billableItems)
        .where(eq(schema.billableItems.id, itemId));
    }
    await db
      .delete(schema.taxDefinitions)
      .where(inArray(schema.taxDefinitions.id, [current.id, retired.id]));
  }
});

/**
 * The credit at the foot of the pages a customer opens.
 *
 * The shared invoice and the customer portal are the pages a stranger
 * actually sees — the business's own customer, opening a bill — so they carry
 * the same line every other public page does, and nothing a business has
 * stored changes it.
 */
test("the shared page and the portal carry the credit, whatever is stored", async () => {
  const { url } = await sharedInvoice();
  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const portalPath = new URL(((await minted.json()) as { url: string }).url)
    .pathname;

  const setCredit = (text: string | null, link: string | null = null) =>
    db
      .update(schema.organizations)
      .set({ creditText: text, creditUrl: link })
      .where(eq(schema.organizations.id, orgId));
  const sharePath = new URL(url, "http://localhost").pathname;
  const page = async (path: string) =>
    await (await app.request(`http://localhost${path}`)).text();

  try {
    for (const path of [sharePath, portalPath]) {
      expect(await page(path)).toContain("Powered by Sentrello");
    }

    // A line of its own, stored by a release that offered one, is not drawn
    // in ours' place.
    await setCredit("Built by Pike & Co", "https://pike.example");
    for (const path of [sharePath, portalPath]) {
      const html = await page(path);
      expect(html).toContain("Powered by Sentrello");
      expect(html).not.toContain("Built by Pike");
      expect(html).not.toContain("pike.example");
    }

    // Nor does an empty one take the line away.
    await setCredit("");
    for (const path of [sharePath, portalPath]) {
      expect(await page(path)).toContain("Powered by Sentrello");
    }
  } finally {
    // Back to untouched, so no later test inherits this one's choice.
    await setCredit(null);
  }
});

// ---------------------------------------------------------------------------
// More than one tax on a line
// ---------------------------------------------------------------------------

async function makeTax(values: {
  name: string;
  /** Basis points. A definition written this way alone is a pre-migration
   * row: `rate_ppm` stays null and every reader must take `rate_bp` × 100. */
  rateBp: number;
  /** Millionths, for rates basis points cannot say — QST's 99,750. */
  ratePpm?: number;
  categoryCode?: string;
  recoverable?: boolean;
}): Promise<string> {
  const [made] = await db
    .insert(schema.taxDefinitions)
    .values({ organizationId: orgId, categoryCode: "S", ...values })
    .returning();
  if (!made) throw new Error("could not create tax definition");
  return made.id;
}

async function journalOf(invoiceId: string) {
  const [entry] = await entriesFor(`invoice:${invoiceId}`);
  if (!entry) throw new Error("no journal entry for the invoice");
  const lines = await db
    .select({
      code: schema.accounts.code,
      name: schema.accounts.name,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(eq(schema.journalLines.entryId, entry.id));
  return lines;
}

test("a Canadian invoice carries GST and PST on one line, to the cent", async () => {
  const gst = await makeTax({ name: "GST 5%", rateBp: 500 });
  const pst = await makeTax({
    name: "PST 7% (British Columbia)",
    rateBp: 700,
    recoverable: false,
  });

  const { res, body } = await createInvoice([
    {
      description: "Install",
      quantity: 1,
      unitPrice: 10_000,
      taxDefinitionIds: [gst, pst],
    },
  ]);
  expect(res.status).toBe(201);
  const invoice = body.invoice;
  expect(invoice.subtotalCents).toBe(10_000);
  expect(invoice.taxCents).toBe(1_200);
  expect(invoice.totalCents).toBe(11_200);

  // The split the two filings need, banded per definition.
  const bands = await db
    .select()
    .from(schema.documentTaxes)
    .where(
      and(
        eq(schema.documentTaxes.documentType, "invoice"),
        eq(schema.documentTaxes.documentId, invoice.id),
      ),
    );
  expect(bands).toHaveLength(2);
  expect(bands.find((b) => b.taxDefinitionId === gst)?.taxCents).toBe(500);
  expect(bands.find((b) => b.taxDefinitionId === pst)?.taxCents).toBe(700);

  // And each tax reaches its own liability account, in a balanced entry.
  const journal = await journalOf(invoice.id);
  const debits = journal.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = journal.reduce((sum, l) => sum + l.creditCents, 0);
  expect(debits).toBe(credits);
  const gstLine = journal.find((l) => l.name === "Tax Payable — GST 5%");
  const pstLine = journal.find(
    (l) => l.name === "Tax Payable — PST 7% (British Columbia)",
  );
  expect(gstLine?.creditCents).toBe(500);
  expect(pstLine?.creditCents).toBe(700);
});

test("a Quebec invoice charges QST at exactly 9.975% and balances", async () => {
  const gst = await makeTax({
    name: "GST 5% QC",
    rateBp: 500,
    ratePpm: 50_000,
  });
  const qst = await makeTax({
    name: "QST 9.975%",
    // 9.975% has no whole number of basis points; the nearest, 998, is what
    // the column keeps for legacy readers. The millionths are the rate.
    rateBp: 998,
    ratePpm: 99_750,
  });

  const { res, body } = await createInvoice([
    {
      description: "Consulting",
      quantity: 1,
      unitPrice: 8_765,
      taxDefinitionIds: [gst, qst],
    },
  ]);
  expect(res.status).toBe(201);
  const invoice = body.invoice;
  // 87.65 × 5% = 4.3825 → 4.38; 87.65 × 9.975% = 8.7430875 → 8.74 — each
  // rounded on the line. At 998 basis points the QST would have been 8.75.
  expect(invoice.taxCents).toBe(438 + 874);
  expect(invoice.totalCents).toBe(8_765 + 1_312);

  // The document froze the exact rate, not the basis-point approximation.
  const bands = await db
    .select()
    .from(schema.documentTaxes)
    .where(
      and(
        eq(schema.documentTaxes.documentType, "invoice"),
        eq(schema.documentTaxes.documentId, invoice.id),
      ),
    );
  expect(bands.find((b) => b.taxDefinitionId === qst)?.ratePpm).toBe(99_750);

  // And the books balance, each authority carrying its own liability.
  const journal = await journalOf(invoice.id);
  expect(journal.reduce((sum, l) => sum + l.debitCents, 0)).toBe(
    journal.reduce((sum, l) => sum + l.creditCents, 0),
  );
  expect(
    journal.find((l) => l.name === "Tax Payable — QST 9.975%")?.creditCents,
  ).toBe(874);
});

test("a single-tax invoice still posts to Tax Payable, exactly as before", async () => {
  // The UK VAT return reads account 2200 by code. One tax on a document is
  // the case every existing customer is, and it must not move.
  const vat = await makeTax({ name: "VAT 20%", rateBp: 2000 });
  const { res, body } = await createInvoice([
    {
      description: "Work",
      quantity: 1,
      unitPrice: 10_000,
      taxDefinitionId: vat,
    },
  ]);
  expect(res.status).toBe(201);
  const invoice = body.invoice;
  expect(invoice.taxCents).toBe(2000);

  const journal = await journalOf(invoice.id);
  const taxLine = journal.find((l) => l.code === "2200");
  expect(taxLine?.creditCents).toBe(2000);
  expect(journal.some((l) => l.code.startsWith("2200-"))).toBe(false);
});

test("a document written before lines could carry two taxes is untouched", async () => {
  /**
   * The migration guarantee, proven over pre-existing data.
   *
   * This draft is written the way every row in the table looked before the
   * `taxes` column existed: single-tax columns filled, `taxes` null, a
   * one-band breakdown. Issuing and reading it must produce exactly the
   * figures the old code produced.
   */
  const [old] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `LEGACY-${crypto.randomUUID().slice(0, 8)}`,
      status: "draft",
      currency: "USD",
      subtotalCents: 10_001,
      taxCents: 875,
      totalCents: 10_876,
    })
    .returning();
  if (!old) throw new Error("could not write the legacy invoice");
  await db.insert(schema.invoiceLines).values({
    invoiceId: old.id,
    description: "As billed in 2025",
    quantity: 2,
    quantityMilli: 1500,
    unitPriceCents: 6_667,
    taxRateBp: 875,
    // Exactly what the migration leaves behind on every existing row.
    taxes: null,
  });
  await db.insert(schema.documentTaxes).values({
    organizationId: orgId,
    documentType: "invoice",
    documentId: old.id,
    taxDefinitionId: null,
    name: "8.75%",
    rateBp: 875,
    categoryCode: "S",
    taxableCents: 10_001,
    taxCents: 875,
  });

  const issued = await app.request(
    `http://localhost/api/invoices/${old.id}/issue`,
    { method: "POST", headers },
  );
  expect(issued.status).toBe(200);

  const [after] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, old.id));
  expect(after?.subtotalCents).toBe(10_001);
  expect(after?.taxCents).toBe(875);
  expect(after?.totalCents).toBe(10_876);

  // Posted the way it always was: one credit to Tax Payable, balanced.
  const journal = await journalOf(old.id);
  expect(journal.find((l) => l.code === "2200")?.creditCents).toBe(875);
  expect(journal.reduce((sum, l) => sum + l.debitCents, 0)).toBe(
    journal.reduce((sum, l) => sum + l.creditCents, 0),
  );

  // And the screen reads back the stored figures, not a restatement.
  const read = await app.request(`http://localhost/api/invoices/${old.id}`, {
    headers,
  });
  const detail = (await read.json()) as {
    invoice: { subtotalCents: number; taxCents: number; totalCents: number };
    bands: { rateBp: number; taxCents: number }[];
  };
  expect(detail.invoice.taxCents).toBe(875);
  expect(detail.bands).toHaveLength(1);
  expect(detail.bands[0]?.taxCents).toBe(875);
});

test("converting a quote carries both taxes onto the invoice", async () => {
  const gst = await makeTax({ name: "GST 5% conv", rateBp: 500 });
  const qst = await makeTax({ name: "QST conv", rateBp: 998, ratePpm: 99_750 });

  const quoted = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Fit-out",
          quantity: 1,
          unitPrice: 50_000,
          taxDefinitionIds: [gst, qst],
        },
      ],
    }),
  });
  expect(quoted.status).toBe(201);
  const { quote } = (await quoted.json()) as {
    quote: { id: string; taxCents: number };
  };
  // 500.00 × 9.975% = 49.875 → 49.88, the exact rate rather than 998 bp.
  expect(quote.taxCents).toBe(2_500 + 4_988);

  const converted = await app.request(
    `http://localhost/api/quotes/${quote.id}/convert`,
    { method: "POST", headers },
  );
  expect(converted.status).toBe(201);
  const { invoice } = (await converted.json()) as {
    invoice: { id: string; taxCents: number };
  };
  expect(invoice.taxCents).toBe(quote.taxCents);

  const [line] = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  expect(line?.taxes).toHaveLength(2);
  expect(line?.taxes?.map((t) => t.taxDefinitionId).sort()).toEqual(
    [gst, qst].sort(),
  );

  // Both authorities' accounts carry their own liability.
  const journal = await journalOf(invoice.id);
  expect(
    journal.find((l) => l.name === "Tax Payable — GST 5% conv")?.creditCents,
  ).toBe(2_500);
  expect(
    journal.find((l) => l.name === "Tax Payable — QST conv")?.creditCents,
  ).toBe(4_988);
});

test("the same tax twice on one line is refused, not halved or doubled", async () => {
  const gst = await makeTax({ name: "GST dup", rateBp: 500 });
  const { res } = await createInvoice([
    {
      description: "Twice-taxed",
      quantity: 1,
      unitPrice: 10_000,
      taxDefinitionIds: [gst, gst],
    },
  ]);
  expect(res.status).toBe(400);
});

test("the taxes endpoint stores millionths, and basis points still work", async () => {
  // The finer unit through the API: 9.975% arrives as 99,750 millionths.
  const fine = await app.request("http://localhost/api/invoicing/taxes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "QST via API", ratePpm: 99_750 }),
  });
  expect(fine.status).toBe(201);
  const made = (await fine.json()) as {
    tax: { id: string; ratePpm: number | null; rateBp: number };
  };
  expect(made.tax.ratePpm).toBe(99_750);
  // The basis-point column keeps the nearest whole figure for old readers.
  expect(made.tax.rateBp).toBe(998);

  // A caller still sending basis points gets the identical rate, ×100.
  const legacy = await app.request("http://localhost/api/invoicing/taxes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "VAT via old client", rateBp: 2000 }),
  });
  expect(legacy.status).toBe(201);
  const old = (await legacy.json()) as {
    tax: { ratePpm: number | null; rateBp: number };
  };
  expect(old.tax.ratePpm).toBe(200_000);
  expect(old.tax.rateBp).toBe(2000);

  // A rate that is not whole millionths is refused, not rounded.
  const fractional = await app.request("http://localhost/api/invoicing/taxes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Typed as percent", ratePpm: 9.975 }),
  });
  expect(fractional.status).toBe(400);
});

/**
 * An edit in basis points is checked like a create in basis points.
 *
 * The create asks `Number.isInteger` of what was sent. The edit multiplied by
 * a hundred first and asked afterwards — and `["5"] * 100` is 500, `[] * 100`
 * is 0, both whole. So a rate edited with a list became 0.05%, or nothing,
 * and every invoice raised against it after that charged it.
 */
test("a list sent as a rate on an edit is refused, not multiplied", async () => {
  const made = await app.request("http://localhost/api/invoicing/taxes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Edited by list", ratePpm: 88_750 }),
  });
  const { tax } = (await made.json()) as { tax: { id: string } };
  for (const rateBp of [["5"], [], {}]) {
    const res = await app.request(
      `http://localhost/api/invoicing/taxes/${tax.id}`,
      { method: "PATCH", headers, body: JSON.stringify({ rateBp }) },
    );
    expect(res.status, `${JSON.stringify(rateBp)} was accepted`).toBe(400);
  }
  const [row] = await db
    .select({ ratePpm: schema.taxDefinitions.ratePpm })
    .from(schema.taxDefinitions)
    .where(eq(schema.taxDefinitions.id, tax.id));
  expect(row?.ratePpm).toBe(88_750);

  // Basis points sent properly still mean what they meant.
  const fine = await app.request(
    `http://localhost/api/invoicing/taxes/${tax.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ rateBp: 800 }) },
  );
  expect(fine.status).toBe(200);
  expect(
    ((await fine.json()) as { tax: { ratePpm: number } }).tax.ratePpm,
  ).toBe(80_000);
});

// "Make it the default" sends the flag alone, and was refused as a request
// with nothing in it to change.
test("a rate can be made the default, and then is the only one", async () => {
  const make = async (name: string, isDefault: boolean) => {
    const res = await app.request("http://localhost/api/invoicing/taxes", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, ratePpm: 50_000, isDefault }),
    });
    return ((await res.json()) as { tax: { id: string } }).tax.id;
  };
  const first = await make("Default before", true);
  const second = await make("Default after", false);
  const patch = (id: string, isDefault: boolean) =>
    app.request(`http://localhost/api/invoicing/taxes/${id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ isDefault }),
    });

  expect((await patch(second, true)).status).toBe(200);
  const defaults = async () =>
    (
      await db
        .select({ id: schema.taxDefinitions.id })
        .from(schema.taxDefinitions)
        .where(
          and(
            eq(schema.taxDefinitions.organizationId, orgId),
            eq(schema.taxDefinitions.isDefault, true),
          ),
        )
    ).map((r) => r.id);
  expect(await defaults()).toEqual([second]);
  expect(await defaults()).not.toContain(first);

  expect((await patch(second, false)).status).toBe(200);
  expect(await defaults()).toEqual([]);
});

test("a definition saved before the finer unit invoices exactly as it did", async () => {
  // A pre-migration row: rate_bp alone, rate_ppm null — makeTax writes it the
  // way the old code did. The invoice it produces must total to the same cent
  // as before the unit changed: 100.01 × 8.75% = 8.7508… → 8.75.
  const oldRate = await makeTax({ name: "Legacy 8.75%", rateBp: 875 });
  const { res, body } = await createInvoice([
    {
      description: "Old rate, same cents",
      quantity: 1,
      unitPrice: 10_001,
      taxDefinitionId: oldRate,
    },
  ]);
  expect(res.status).toBe(201);
  expect(body.invoice.taxCents).toBe(875);
  expect(body.invoice.totalCents).toBe(10_876);

  // And the line froze the equivalent millionths, so the rate reads back
  // identical from either column.
  const [line] = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, body.invoice.id));
  expect(line?.taxRatePpm).toBe(87_500);
  expect(line?.taxRateBp).toBe(875);
});

test("a reverse-charge sale zero-rates, balances the books, and says so on the page", async () => {
  // The cross-border B2B shape: the customer accounts for the VAT, so the
  // document charges none — but the treatment is AE with its wording, never
  // a bare zero that reads as domestic zero-rating.
  const reverseCharge = await makeTax({
    name: "Reverse charge (EU B2B)",
    rateBp: 0,
    ratePpm: 0,
    categoryCode: "AE",
  });

  const { res, body } = await createInvoice([
    {
      description: "Consulting, cross-border",
      quantity: 1,
      unitPrice: 100_000,
      taxDefinitionId: reverseCharge,
    },
  ]);
  expect(res.status).toBe(201);
  expect(body.invoice.taxCents).toBe(0);
  expect(body.invoice.totalCents).toBe(100_000);

  // The band froze the category, which is what the e-invoice states.
  const [band] = await db
    .select()
    .from(schema.documentTaxes)
    .where(
      and(
        eq(schema.documentTaxes.documentType, "invoice"),
        eq(schema.documentTaxes.documentId, body.invoice.id),
      ),
    );
  expect(band?.categoryCode).toBe("AE");
  expect(band?.taxCents).toBe(0);

  // The ledger balances with no VAT collected: the whole debt is income,
  // and no tax liability account is touched.
  const entries = await db
    .select()
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `invoice:${body.invoice.id}`),
      ),
    );
  expect(entries).toHaveLength(1);
  const lines = await db
    .select()
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, entries[0]?.id ?? ""));
  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = lines.reduce((sum, l) => sum + l.creditCents, 0);
  expect(debits).toBe(credits);
  expect(debits).toBe(100_000);
  expect(lines).toHaveLength(2); // receivable and income; no tax credit

  // The page the customer opens carries the statutory mention — for many of
  // them this page is the invoice.
  await app.request(`http://localhost/api/invoices/${body.invoice.id}/share`, {
    method: "POST",
    headers,
  });
  const [row] = await db
    .select({ shareToken: schema.invoices.shareToken })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, body.invoice.id));
  const page = await app.request(
    `http://localhost/share/invoice/${row?.shareToken}`,
  );
  const html = await page.text();
  expect(html).toContain("Reverse charge — customer to account for VAT.");
});

test("an exempt band's own wording reaches the page, once, however many bands share it", async () => {
  const exempt = await makeTax({
    name: "Exempt (education)",
    rateBp: 0,
    ratePpm: 0,
    categoryCode: "E",
  });
  await db
    .update(schema.taxDefinitions)
    .set({ description: "Exempt from VAT under Article 132 (education)" })
    .where(eq(schema.taxDefinitions.id, exempt));

  const { body } = await createInvoice([
    {
      description: "Tuition",
      quantity: 1,
      unitPrice: 40_000,
      taxDefinitionId: exempt,
    },
  ]);

  await app.request(`http://localhost/api/invoices/${body.invoice.id}/share`, {
    method: "POST",
    headers,
  });
  const [row] = await db
    .select({ shareToken: schema.invoices.shareToken })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, body.invoice.id));
  const page = await app.request(
    `http://localhost/share/invoice/${row?.shareToken}`,
  );
  const html = await page.text();
  expect(html).toContain("Exempt from VAT under Article 132 (education)");
});

test("with no mail server connected, sending refuses instead of claiming sent", async () => {
  // The no-op adapter drops mail on the floor; before the guard these routes
  // answered "sent" anyway, wrote a delivery onto the timeline that never
  // happened, and flipped quotes to a "sent" the customer never saw.
  const key = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = undefined;
  try {
    const created = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        lines: [{ description: "Unsendable", quantity: 1, unitPrice: 1000 }],
      }),
    });
    const { invoice } = (await created.json()) as {
      invoice: { id: string; number: string };
    };

    const sent = await app.request(
      `http://localhost/api/invoices/${invoice.id}/send`,
      { method: "POST", headers },
    );
    expect(sent.status).toBe(400);
    expect(((await sent.json()) as { error: string }).error).toContain(
      "no mail server",
    );

    // and nothing false lands on the customer's timeline
    const timeline = await db
      .select()
      .from(schema.activities)
      .where(eq(schema.activities.contactId, contactId));
    expect(
      timeline.some((a) => a.body?.includes(`Sent invoice ${invoice.number}`)),
    ).toBe(false);

    const quoted = await app.request("http://localhost/api/quotes", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        lines: [{ description: "Unsendable", quantity: 1, unitPrice: 1000 }],
      }),
    });
    const { quote } = (await quoted.json()) as { quote: { id: string } };
    const quoteSend = await app.request(
      `http://localhost/api/quotes/${quote.id}/send`,
      { method: "POST", headers },
    );
    expect(quoteSend.status).toBe(400);
    const [after] = await db
      .select({ status: schema.quotes.status })
      .from(schema.quotes)
      .where(eq(schema.quotes.id, quote.id));
    expect(after?.status).toBe("draft");

    // the portal link still comes back — only the sending is refused
    const link = await app.request(
      `http://localhost/api/contacts/${contactId}/portal-link?send=1`,
      { method: "POST", headers },
    );
    expect(link.status).toBe(400);
    const body = (await link.json()) as { url?: string; sent?: boolean };
    expect(body.sent).toBe(false);
    expect(body.url).toContain("/portal/");
  } finally {
    process.env.RESEND_API_KEY = key;
  }
});

test("the shared page names the status in the customer's words, not the enum", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        { description: "Status wording", quantity: 1, unitPrice: 20_000 },
      ],
    }),
  });
  const { invoice } = (await created.json()) as { invoice: { id: string } };
  await app.request(`http://localhost/api/invoices/${invoice.id}/share`, {
    method: "POST",
    headers,
  });
  const [row] = await db
    .select({ shareToken: schema.invoices.shareToken })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));

  const page = async () =>
    (
      await app.request(`http://localhost/share/invoice/${row?.shareToken}`)
    ).text();

  // "open" is the ledger's word; the person being billed reads "Unpaid".
  expect(await page()).toContain('<span class="pill">Unpaid</span>');

  await app.request(`http://localhost/api/invoices/${invoice.id}/payments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ amountCents: 10_000 }),
  });
  expect(await page()).toContain('<span class="pill">Part paid</span>');
});

/**
 * Deliberately left alone: a share link is scoped to one document and may be
 * forwarded on its own — to an accountant, to a subcontractor — without
 * handing over the broader, per-customer portal token. Offering the wider
 * account here would put that stronger credential somewhere the narrower one
 * was going instead.
 */
test("a shared document offers no account link — that credential is not this page's", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [{ description: "Share scope", quantity: 1, unitPrice: 5_000 }],
    }),
  });
  const { invoice } = (await created.json()) as { invoice: { id: string } };
  await app.request(`http://localhost/api/invoices/${invoice.id}/share`, {
    method: "POST",
    headers,
  });
  const [row] = await db
    .select({ shareToken: schema.invoices.shareToken })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));

  const html = await (
    await app.request(`http://localhost/share/invoice/${row?.shareToken}`)
  ).text();
  expect(html).not.toContain("/account/");
  expect(html).not.toContain("See everything you have with us");
});

/**
 * The receipt is the one transactional email that asks nothing further of the
 * customer, so it is the one that offers the wider account — same token the
 * portal link already carries in the same message, sent to the same address.
 */
test("a receipt carries the customer's own account link, same token as the portal link", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [{ description: "Receipt link", quantity: 1, unitPrice: 5_000 }],
    }),
  });
  const { invoice } = (await created.json()) as { invoice: { id: string } };

  const sent: { to?: string; subject?: string; html?: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith("https://api.resend.com/")) {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ id: "stubbed" }), { status: 200 });
    }
    // Anything this stub does not know about is a test reaching the real
    // internet, and the way that reports itself is `ECONNREFUSED` from
    // inside Bun's http client — a stack with no test name in it, which
    // cost an afternoon being read as an intermittent fault. Say what
    // happened instead.
    throw new Error(
      `a test asked the real network for ${url}; stub it, or stop asking`,
    );
  }) as typeof fetch;

  try {
    await app.request(`http://localhost/api/invoices/${invoice.id}/payments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ amountCents: 5_000 }),
    });
  } finally {
    globalThis.fetch = realFetch;
  }

  // The subject names the business before the invoice — "Receipt from Barker
  // Pawski for invoice INV-0104" — so this matches the word rather than the
  // opening of a sentence it does not own.
  const receipt = sent.find((m) => m.subject?.startsWith("Receipt"));
  if (!receipt?.html) throw new Error("no receipt was sent");

  const portalMatch = receipt.html.match(/\/portal\/([\w-]{43})/);
  const accountMatch = receipt.html.match(/\/account\/([\w-]{43})/);
  expect(portalMatch?.[1]).toBeTruthy();
  // The same token, not a second credential minted for the same purpose.
  expect(accountMatch?.[1]).toBe(portalMatch?.[1]);
  expect(receipt.html).toContain("See everything you have with us");
});

/**
 * A business that quotes gross, end to end.
 *
 * The arithmetic itself is held by `money.test.ts`; what this holds is that
 * the setting reaches the document, the document keeps its own copy of the
 * answer, and the figure a UK business typed is the figure the invoice asks
 * for. That last one is the whole feature: £120 inc. VAT has to be £120.
 */
test("a business that quotes gross raises an invoice that asks for the gross", async () => {
  const { tax } = (await (
    await app.request("http://localhost/api/invoicing/taxes", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "VAT 20%", ratePpm: 200_000 }),
    })
  ).json()) as { tax: { id: string } };

  const settings = (await (
    await app.request("http://localhost/api/invoicing/settings", { headers })
  ).json()) as { settings: { pricesIncludeTax?: boolean } };
  expect(settings.settings.pricesIncludeTax ?? false).toBe(false);

  await app.request("http://localhost/api/invoicing/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ pricesIncludeTax: true }),
  });

  try {
    const created = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        status: "draft",
        lines: [
          {
            description: "A day on site",
            quantity: 1,
            unitPrice: 12_000,
            taxDefinitionId: tax.id,
          },
        ],
      }),
    });
    expect(created.status).toBe(201);
    const { invoice } = (await created.json()) as {
      invoice: {
        id: string;
        pricesIncludeTax: boolean;
        subtotalCents: number;
        taxCents: number;
        totalCents: number;
      };
    };

    // £120 was typed and £120 is owed — the VAT came out of it, not onto it.
    expect(invoice.totalCents).toBe(12_000);
    expect(invoice.subtotalCents).toBe(10_000);
    expect(invoice.taxCents).toBe(2_000);
    // And the document says so itself, so an edit later cannot re-read its
    // gross prices as net.
    expect(invoice.pricesIncludeTax).toBe(true);

    // The band a tax return reads is banded on the net, not the gross.
    const [band] = await db
      .select()
      .from(schema.documentTaxes)
      .where(
        and(
          eq(schema.documentTaxes.organizationId, orgId),
          eq(schema.documentTaxes.documentId, invoice.id),
        ),
      );
    expect(band?.taxableCents).toBe(10_000);
    expect(band?.taxCents).toBe(2_000);

    // The customer's own copy of it says the prices include the tax, so the
    // £120 line above a £100 subtotal reads as arithmetic rather than a bug.
    await app.request(`http://localhost/api/invoices/${invoice.id}/publish`, {
      method: "POST",
      headers,
    });
    const [row] = await db
      .select({ shareToken: schema.invoices.shareToken })
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invoice.id));
    if (row?.shareToken) {
      const page = await app.request(
        `http://localhost/share/invoice/${row.shareToken}`,
      );
      const html = await page.text();
      expect(html).toContain("Unit price (inc. tax)");
    }

    /*
     * Switching the setting back does not restate what is already raised.
     * The draft is edited afterwards and must still come to £120 — a business
     * that changed its mind in March must not find February's invoices worth
     * a fifth more.
     */
    await app.request("http://localhost/api/invoicing/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ pricesIncludeTax: false }),
    });
    const patched = await app.request(
      `http://localhost/api/invoices/${invoice.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          lines: [
            {
              description: "A day on site",
              quantity: 1,
              unitPrice: 12_000,
              taxDefinitionId: tax.id,
            },
          ],
        }),
      },
    );
    expect(patched.status).toBe(200);
    const after = (await patched.json()) as {
      invoice: { totalCents: number; taxCents: number };
    };
    expect(after.invoice.totalCents).toBe(12_000);
    expect(after.invoice.taxCents).toBe(2_000);

    // A net-quoted invoice raised now behaves exactly as it always did.
    const net = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: "USD",
        status: "draft",
        lines: [
          {
            description: "A day on site",
            quantity: 1,
            unitPrice: 12_000,
            taxDefinitionId: tax.id,
          },
        ],
      }),
    });
    const plain = (await net.json()) as {
      invoice: { totalCents: number; pricesIncludeTax: boolean };
    };
    expect(plain.invoice.pricesIncludeTax).toBe(false);
    expect(plain.invoice.totalCents).toBe(14_400);
  } finally {
    await app.request("http://localhost/api/invoicing/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ pricesIncludeTax: false }),
    });
  }
});

/**
 * The merge's own tenancy filter, which nothing held.
 *
 * `consolidate.ts` ends in an update that soft-deletes the drafts it merged.
 * Every id reaching it was read back through an organization-filtered select
 * first, so in practice nothing could reach a stranger's row — but that is a
 * query that happens to be safe rather than one that says so, and the file was
 * one of the four the 10 September mutation sweep could not kill. Same shape
 * as `documents.test.ts`: a row planted for a second business that an unscoped
 * query would destroy, and the assertion that it is still there.
 */
test("merging refuses a draft belonging to another business, and destroys none of it", async () => {
  const other = await makeOrganization(
    `other-${crypto.randomUUID().slice(0, 8)}`,
  );
  const [theirs] = await db
    .insert(schema.invoices)
    .values({
      organizationId: other,
      number: `THEIRS-${suffix}`,
      status: "draft",
      totalCents: 9_900,
    })
    .returning();
  if (!theirs) throw new Error("planted invoice returned no row");

  try {
    const draft = async () => {
      const res = await app.request("http://localhost/api/invoices", {
        method: "POST",
        headers,
        body: JSON.stringify({
          contactId,
          status: "draft",
          lines: [
            { description: "A visit", quantity: 1, unitPriceCents: 10_000 },
          ],
        }),
      });
      return ((await res.json()) as { invoice: { id: string } }).invoice;
    };
    const mine = await draft();

    const res = await app.request("http://localhost/api/invoices/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ invoiceIds: [mine.id, theirs.id] }),
    });
    // Fails closed: not "merged what it could", not a 200 with one source.
    expect(res.status).toBe(404);

    // Their draft is untouched — not soft-deleted, not merged away.
    const [after] = await db
      .select({
        deletedAt: schema.invoices.deletedAt,
        status: schema.invoices.status,
      })
      .from(schema.invoices)
      .where(eq(schema.invoices.id, theirs.id));
    expect(after?.deletedAt).toBeNull();
    expect(after?.status).toBe("draft");

    // And ours is untouched too: a refused merge must not half-happen.
    const [ours] = await db
      .select({ deletedAt: schema.invoices.deletedAt })
      .from(schema.invoices)
      .where(eq(schema.invoices.id, mine.id));
    expect(ours?.deletedAt).toBeNull();

    // The refusal is not a function that always says no: two of our own still
    // merge, and the sources are the rows that get filed away.
    const second = await draft();
    const good = await app.request(
      "http://localhost/api/invoices/consolidate",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ invoiceIds: [mine.id, second.id] }),
      },
    );
    expect(good.status).toBe(201);
    const [merged] = await db
      .select({ deletedAt: schema.invoices.deletedAt })
      .from(schema.invoices)
      .where(eq(schema.invoices.id, mine.id));
    expect(merged?.deletedAt).not.toBeNull();
  } finally {
    await dropOrganization(other);
  }
});

/**
 * The letterhead id, which was the one body id left unverified.
 *
 * It was inert — `templateFor` filters by organization and falls back to the
 * default — and inert by accident is not a security posture: the row still
 * held a stranger's id, waiting for the next reader written without the
 * filter, which is exactly how the contact leak worked. Normalised rather than
 * refused, because a missing letterhead has a correct answer and a missing
 * customer does not; the reasoning is written out over `ownedTemplateId`.
 */
test("a letterhead belonging to somebody else is never written onto a document", async () => {
  const other = await makeOrganization(
    `other-${crypto.randomUUID().slice(0, 8)}`,
  );
  const [theirs] = await db
    .insert(schema.documentTemplates)
    .values({ organizationId: other, name: `Their letterhead ${suffix}` })
    .returning();
  const [ours] = await db
    .insert(schema.documentTemplates)
    .values({ organizationId: orgId, name: `Our letterhead ${suffix}` })
    .returning();
  if (!theirs || !ours) throw new Error("template insert returned no row");

  const raise = async (templateId: string) => {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        status: "draft",
        templateId,
        lines: [{ description: "A visit", quantity: 1, unitPriceCents: 1_000 }],
      }),
    });
    expect(res.status).toBe(201);
    return (
      (await res.json()) as {
        invoice: { id: string; templateId: string | null };
      }
    ).invoice;
  };

  // Ours is kept, which is what makes the two below mean something.
  expect((await raise(ours.id)).templateId).toBe(ours.id);

  // Theirs is not written at all. The document goes out on this business's
  // own default letterhead, which is what the reader already did with it.
  const foreign = await raise(theirs.id);
  expect(foreign.templateId).toBeNull();

  // A letterhead that has since been deleted is cleared rather than refused:
  // templates are deleted outright and the edit form sends the stored id back,
  // so refusing would make every such draft unsaveable.
  const gone = await raise(crypto.randomUUID());
  expect(gone.templateId).toBeNull();

  // And the same on the way through an edit, which is the path that would
  // have rewritten a clean row with a stranger's id.
  const patched = await app.request(
    `http://localhost/api/invoices/${foreign.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ templateId: theirs.id }),
    },
  );
  expect(patched.status).toBe(200);
  const [after] = await db
    .select({ templateId: schema.invoices.templateId })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, foreign.id));
  expect(after?.templateId).toBeNull();

  // Nothing anywhere in this business points at their letterhead.
  const carrying = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.templateId, theirs.id));
  expect(carrying.length).toBe(0);

  await dropOrganization(other);
});

/**
 * A business outside the United States can raise an invoice.
 *
 * It could not, until 2026-09-27. The invoice form sent `currency: "USD"` on
 * every create and every edit, and the route defaulted the same way when a
 * caller said nothing — so a business keeping its books in pounds or euros
 * produced a document in a foreign currency from its own main screen, and
 * the route then refused it because nobody had recorded a dollar rate. The
 * refusal was right: guessing a rate puts a plausible and wrong number in
 * the books. The default was wrong, and it locked out three of our four
 * markets while everything beneath it — the stored rate, settlement gain
 * and loss, period-end revaluation — had worked all along.
 *
 * Two things are asserted, because one without the other is still broken:
 * the document is raised at all, and the currency it is stored in is the
 * one its exchange rate was fixed against.
 */
test("an invoice with no currency named is the business's own, not the dollar", async () => {
  await db
    .update(schema.organizations)
    .set({ baseCurrency: "GBP" })
    .where(eq(schema.organizations.id, orgId));

  try {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        lines: [{ description: "Consulting", quantity: 1, unitPrice: 10000 }],
      }),
    });

    expect(res.status).toBe(201);
    const { invoice } = (await res.json()) as {
      invoice: typeof schema.invoices.$inferSelect;
    };
    expect(invoice.currency).toBe("GBP");
  } finally {
    await db
      .update(schema.organizations)
      .set({ baseCurrency: "USD" })
      .where(eq(schema.organizations.id, orgId));
  }
});

/**
 * A Pay button is offered only when the business can actually take a card.
 *
 * The portal did not ask the account, so a business that had never
 * finished connecting a processor showed its customers a Pay button that posted and returned them to the same page
 * with nothing said. That is the one moment a business cannot afford a
 * broken screen: the customer has decided to pay and been stopped.
 *
 * `canTakeCards` was written for exactly this — its own comment says
 * "asked before a Pay Now button is drawn" — and until 2026-09-28 it had
 * no callers anywhere in the product.
 *
 * The button posts to a route `pro-core` registers, so it is drawn only
 * where that route is — and then only with an account behind it.
 */
test("the portal offers no Pay button until a payment account is connected", async () => {
  const created = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Work", quantity: 1, unitPrice: 5000 }],
    }),
  });
  expect(created.status).toBe(201);

  const minted = await app.request(
    `http://localhost/api/contacts/${contactId}/portal-link`,
    { method: "POST", headers },
  );
  const { url } = (await minted.json()) as { url: string };
  const token = url.split("/portal/")[1] ?? "";

  const before = await app.request(`http://localhost/portal/${token}`);
  expect(before.status).toBe(200);
  expect(await before.text()).not.toContain(">Pay<");

  await db.insert(schema.paymentAccounts).values({
    organizationId: orgId,
    provider: "stripe",
    enabled: true,
    secretKey: "sk_test_not_a_real_key",
  });
  try {
    // An account, and nowhere for the button to post: still no button.
    const nowhere = await app.request(`http://localhost/portal/${token}`);
    expect(await nowhere.text()).not.toContain(">Pay<");

    // The same module beside the route that takes the payment, stood in for
    // by a route of the same method and path.
    const withPay = new Hono<SentrelloEnv>();
    invoicing.register({
      app: withPay,
      registerNav: () => {},
      registerPermission: () => {},
      registerSummary: () => {},
      registerWidget: () => {},
      registerAccountSection: () => {},
      registerSearch: () => {},
      registerPersonalData: () => {},
      registerOnboarding: () => {},
      registerCrawlable: () => {},
      provide: () => {},
      registerJob: () => {},
    });
    withPay.post("/portal/:token/pay/:invoiceId", (c) => c.json({}));
    const after = await withPay.request(`http://localhost/portal/${token}`);
    expect(await after.text()).toContain(">Pay<");
  } finally {
    await db
      .delete(schema.paymentAccounts)
      .where(eq(schema.paymentAccounts.organizationId, orgId));
  }
});

/**
 * A document in the customer's money, from the form that raises it.
 *
 * Everything under this worked from the day it was written — the rate stored
 * on the document, the conversion into the ledger, settlement gain and loss,
 * period-end revaluation, a screen to record a rate on. What was missing was
 * a list: the invoice form had no way to know which currencies this business
 * could price in, so it never asked, so a feature the price list sells could
 * not be reached from the product. Found 2026-09-28.
 *
 * The list has to be exactly the set `POST /api/invoices` accepts, or the
 * form offers a choice the route then refuses.
 */
test("the form is offered the currencies this business can actually invoice in", async () => {
  const bare = (await (
    await app.request("http://localhost/api/invoicing/settings", { headers })
  ).json()) as { baseCurrency: string; currencies: string[] };

  // Nothing recorded, one answer, and the form shows no picker at all.
  expect(bare.currencies).toEqual([bare.baseCurrency]);

  await db.insert(schema.exchangeRates).values([
    {
      organizationId: orgId,
      code: "EUR",
      rateMicro: 1_085_000,
      asOf: new Date("2026-01-01"),
    },
    // A second rate for the same currency is a later day's rate, not a
    // second currency: the picker must not list EUR twice.
    {
      organizationId: orgId,
      code: "EUR",
      rateMicro: 1_090_000,
      asOf: new Date("2026-06-01"),
    },
    {
      organizationId: orgId,
      code: "CAD",
      rateMicro: 730_000,
      asOf: new Date("2026-01-01"),
    },
  ]);

  const priced = (await (
    await app.request("http://localhost/api/invoicing/settings", { headers })
  ).json()) as { baseCurrency: string; currencies: string[] };

  // The business's own first — it is the answer for nearly every document.
  expect(priced.currencies[0]).toBe(priced.baseCurrency);
  expect(priced.currencies).toEqual([priced.baseCurrency, "CAD", "EUR"]);

  // And every one of them is a currency the route will take.
  for (const code of priced.currencies) {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId,
        currency: code,
        status: "draft",
        lines: [{ description: `in ${code}`, quantity: 1, unitPrice: 5000 }],
      }),
    });
    expect(res.status, `${code} was offered and then refused`).toBe(201);
    const { invoice } = (await res.json()) as { invoice: { currency: string } };
    expect(invoice.currency).toBe(code);
  }

  // The other direction: one the form does not offer is one the route
  // declines, rather than posting at a rate nobody recorded.
  const guess = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "JPY",
      status: "draft",
      lines: [{ description: "yen", quantity: 1, unitPrice: 5000 }],
    }),
  });
  expect(guess.status).toBe(400);

  await db
    .delete(schema.exchangeRates)
    .where(eq(schema.exchangeRates.organizationId, orgId));
});

/**
 * A quote is written in the same money as the invoice it becomes.
 *
 * `quotes.currency` defaults to USD and this route passed the field straight
 * through, so every quote raised on a GBP or EUR instance said dollars — on
 * the copy the customer read — and then failed at Convert, because no dollar
 * rate had ever been recorded. The invoice route was fixed on 2026-09-27 and
 * its twin was missed.
 */
test("a quote is raised in the business's own currency, not the dollar", async () => {
  // A business that is not American, which is where the default was wrong
  // and where a suite that runs entirely in dollars cannot see it.
  await db
    .update(schema.organizations)
    .set({ baseCurrency: "GBP" })
    .where(eq(schema.organizations.id, orgId));

  const res = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      lines: [{ description: "Roof survey", quantity: 1, unitPrice: 10_000 }],
    }),
  });
  expect(res.status).toBe(201);
  const { quote } = (await res.json()) as {
    quote: { id: string; currency: string };
  };

  expect(quote.currency).toBe("GBP");

  // And the quote converts, which is the thing the old default made
  // impossible on three of our four markets.
  const converted = await app.request(
    `http://localhost/api/quotes/${quote.id}/convert`,
    { method: "POST", headers },
  );
  expect(converted.status).toBe(201);

  // A currency nobody has priced is refused while the quote is still a
  // draft, rather than at the moment the customer has already agreed to it.
  const guess = await app.request("http://localhost/api/quotes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "JPY",
      lines: [{ description: "Roof survey", quantity: 1, unitPrice: 10_000 }],
    }),
  });
  expect(guess.status).toBe(400);
  expect(((await guess.json()) as { error: string }).error).toContain("JPY");

  await db
    .update(schema.organizations)
    .set({ baseCurrency: "USD" })
    .where(eq(schema.organizations.id, orgId));
});

/**
 * And the quote it drafts is in the business's own money.
 *
 * `quotes.currency` defaults to USD and this writer did not state it, so a deal
 * worth £2,400 on a British instance became a quote for $2,400 — the right
 * figure with the wrong currency beside it, which is the shape that survives
 * every check because the document agrees with itself.
 *
 * The currency is put back at the end, because this suite's other tests are
 * written against a dollar business.
 */
test("a deal quoted on a pound instance is quoted in pounds", async () => {
  await db
    .update(schema.organizations)
    .set({ baseCurrency: "GBP" })
    .where(eq(schema.organizations.id, orgId));

  const [deal] = await db
    .insert(schema.deals)
    .values({
      organizationId: orgId,
      name: "Replace the back fence",
      amountCents: 240_000,
      contactIds: [contactId],
    })
    .returning();
  if (!deal) throw new Error("could not create the deal");

  const res = await app.request(`http://localhost/api/deals/${deal.id}/quote`, {
    method: "POST",
    headers,
  });
  expect(res.status).toBe(201);
  const { quote } = (await res.json()) as {
    quote: { currency: string; totalCents: number };
  };
  expect(quote.currency).toBe("GBP");
  expect(quote.totalCents).toBe(240_000);

  await db
    .update(schema.organizations)
    .set({ baseCurrency: "USD" })
    .where(eq(schema.organizations.id, orgId));
});

/**
 * Two billing settings saved at once, and both kept.
 *
 * The screen saves one field per change, and this route read a field left out
 * as its default — so the screen sent back every field it had loaded, and two
 * changes in quick succession each wrote the other's old value. A field left
 * out is left alone now, under a lock, and these five arriving together are
 * all still there afterwards.
 */
test("billing settings saved at the same moment all survive", async () => {
  const put = (body: Record<string, unknown>) =>
    app.request("http://localhost/api/invoicing/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
  await put({
    defaultDueDays: 30,
    lateFeeGraceDays: 7,
    defaultPaymentTerms: null,
    overpaymentPolicy: "refuse",
    units: ["hour"],
  });

  const answers = await Promise.all([
    put({ defaultDueDays: 14 }),
    put({ lateFeeGraceDays: 21 }),
    put({ defaultPaymentTerms: "Payable on receipt" }),
    put({ overpaymentPolicy: "credit" }),
    put({ units: ["hour", "visit"] }),
  ]);
  expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);

  const { settings } = (await (
    await app.request("http://localhost/api/invoicing/settings", { headers })
  ).json()) as { settings: Record<string, unknown> };
  expect(settings).toMatchObject({
    defaultDueDays: 14,
    lateFeeGraceDays: 21,
    defaultPaymentTerms: "Payable on receipt",
    overpaymentPolicy: "credit",
    units: ["hour", "visit"],
  });

  // Put back, for any test after this one that reads the policy.
  await put({ overpaymentPolicy: "refuse", defaultDueDays: 30 });
});

/**
 * A rate and a name changed at once, and both kept.
 *
 * A partial edit is validated as a whole, so the fields it leaves out are read
 * from the row and written back — and two edits together both read the row
 * first. The renaming put the old rate back over the correction. Several
 * rounds, because the loss needed the renaming to land second.
 */
test("a tax rate corrected while somebody renames it keeps both changes", async () => {
  for (let round = 0; round < 5; round++) {
    const made = (await (
      await app.request("http://localhost/api/invoicing/taxes", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: `Sales tax ${round}`, ratePpm: 80_000 }),
      })
    ).json()) as { tax: { id: string } };
    const edit = (body: Record<string, unknown>) =>
      app.request(`http://localhost/api/invoicing/taxes/${made.tax.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify(body),
      });

    const answers = await Promise.all([
      edit({ ratePpm: 82_500 }),
      edit({ name: `County sales tax ${round}` }),
    ]);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);

    const [row] = await db
      .select()
      .from(schema.taxDefinitions)
      .where(eq(schema.taxDefinitions.id, made.tax.id));
    expect(row?.ratePpm).toBe(82_500);
    expect(row?.name).toBe(`County sales tax ${round}`);
  }
});

/**
 * A retired rate charges nothing new, and still saves the drafts raised at it.
 *
 * Retiring takes a rate out of the line editor and nothing behind it asked:
 * the API, or a screen opened before the change, went on charging the old
 * rate on today's work.
 */
test("a retired tax rate is refused on new work and kept on the drafts that carry it", async () => {
  const oldRate = await makeTax({ name: "Retired 6%", rateBp: 600 });
  const line = {
    description: "Call-out",
    quantity: 1,
    unitPriceCents: 10_000,
    taxDefinitionId: oldRate,
  };
  const draft = async () => {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({ contactId, status: "draft", lines: [line] }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { invoice: { id: string } }).invoice;
  };
  const first = await draft();
  const second = await draft();

  const retired = await app.request(
    `http://localhost/api/invoicing/taxes/${oldRate}`,
    { method: "DELETE", headers },
  );
  expect(retired.status).toBe(200);

  const fresh = await createInvoice([line]);
  expect(fresh.res.status).toBe(400);

  const edited = await app.request(
    `http://localhost/api/invoices/${first.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ lines: [{ ...line, unitPriceCents: 12_000 }] }),
    },
  );
  expect(edited.status).toBe(200);

  const merged = await app.request(
    "http://localhost/api/invoices/consolidate",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ invoiceIds: [first.id, second.id] }),
    },
  );
  expect(merged.status).toBe(201);
});

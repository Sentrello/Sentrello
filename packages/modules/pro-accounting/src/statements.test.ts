import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";
import { buildStatement, statementPage } from "./statements";

/**
 * A statement is arithmetic somebody else checks.
 *
 * The customer reading it has their own record of what they paid and when, so
 * the two things that must hold are the order of the lines and the sign of
 * each one. Both are tested here against a hand-worked example rather than
 * against the function's own output.
 */

const contact = { id: "c1", name: "Marsh & Sons", email: "pay@marsh.test" };
const window = {
  from: new Date("2026-01-01"),
  to: new Date("2026-03-31"),
  currency: "USD",
};

test("the running balance follows the dates, not the invoice numbers", () => {
  const statement = buildStatement({
    contact,
    ...window,
    openingCents: 0,
    // INV-0002 was raised first in time; a statement sorted by number would
    // read as though the February payment landed before the January bill.
    invoices: [
      {
        number: "INV-0009",
        kind: "invoice",
        issueDate: new Date("2026-03-02"),
        dueDate: null,
        totalCents: 40_00,
      },
      {
        number: "INV-0002",
        kind: "invoice",
        issueDate: new Date("2026-01-10"),
        dueDate: null,
        totalCents: 100_00,
      },
    ],
    payments: [
      {
        receivedAt: new Date("2026-02-01"),
        amountCents: 60_00,
        invoiceNumber: "INV-0002",
      },
    ],
    now: new Date("2026-03-31"),
  });

  expect(statement.rows.map((r) => r.reference)).toEqual([
    "INV-0002",
    "INV-0002",
    "INV-0009",
  ]);
  expect(statement.rows.map((r) => r.balanceCents)).toEqual([
    100_00, 40_00, 80_00,
  ]);
  expect(statement.closingCents).toBe(80_00);
});

test("a credit note reduces what is owed", () => {
  const statement = buildStatement({
    contact,
    ...window,
    openingCents: 0,
    invoices: [
      {
        number: "INV-0011",
        kind: "invoice",
        issueDate: new Date("2026-02-01"),
        dueDate: null,
        totalCents: 250_00,
      },
      {
        number: "CN-0003",
        kind: "credit_note",
        issueDate: new Date("2026-02-14"),
        dueDate: null,
        totalCents: 50_00,
      },
    ],
    payments: [],
    now: new Date("2026-03-31"),
  });

  const credit = statement.rows[1];
  expect(credit?.kind).toBe("credit_note");
  expect(credit?.amountCents).toBe(-50_00);
  expect(statement.closingCents).toBe(200_00);
});

test("the opening balance carries in and the closing balance carries it out", () => {
  const statement = buildStatement({
    contact,
    ...window,
    openingCents: 75_00,
    invoices: [
      {
        number: "INV-0020",
        kind: "invoice",
        issueDate: new Date("2026-01-05"),
        dueDate: null,
        totalCents: 25_00,
      },
    ],
    payments: [],
    now: new Date("2026-03-31"),
  });

  expect(statement.rows[0]?.balanceCents).toBe(100_00);
  expect(statement.closingCents).toBe(100_00);
});

test("only invoices past their due date count as overdue", () => {
  const statement = buildStatement({
    contact,
    ...window,
    openingCents: 0,
    invoices: [
      {
        number: "INV-0030",
        kind: "invoice",
        issueDate: new Date("2026-01-05"),
        dueDate: new Date("2026-02-05"),
        totalCents: 30_00,
      },
      {
        number: "INV-0031",
        kind: "invoice",
        issueDate: new Date("2026-03-05"),
        // Not due yet on the "now" below, so it is owed but not late.
        dueDate: new Date("2026-04-05"),
        totalCents: 70_00,
      },
    ],
    payments: [],
    now: new Date("2026-03-10"),
  });

  expect(statement.closingCents).toBe(100_00);
  expect(statement.overdueCents).toBe(30_00);
});

test("an invoice due today is not arrears on a statement printed today", () => {
  /*
   * The same rule as the invoice list, the dashboard and the customer's own
   * copy: a due date names a day and the customer has that day. Read against
   * the instant the statement was printed, a bill due on the 5th was arrears
   * from one second past midnight on the 5th — and from the evening of the 4th
   * for a business in New York, because a due date is stored as midnight UTC.
   */
  const invoices = [
    {
      number: "INV-0040",
      kind: "invoice",
      issueDate: new Date("2026-03-05T00:00:00Z"),
      dueDate: new Date("2026-04-05T00:00:00Z"),
      totalCents: 40_00,
    },
  ];

  const onTheDay = buildStatement({
    contact,
    ...window,
    openingCents: 0,
    invoices,
    payments: [],
    now: new Date("2026-04-05T16:00:00Z"),
  });
  expect(onTheDay.overdueCents).toBe(0);

  const theMorningAfter = buildStatement({
    contact,
    ...window,
    openingCents: 0,
    invoices,
    payments: [],
    now: new Date("2026-04-06T09:00:00Z"),
  });
  expect(theMorningAfter.overdueCents).toBe(40_00);

  // And the day is the business's own: one in the morning UTC on the 6th is
  // still the evening of the 5th in New York.
  const stillTheFifthInNewYork = buildStatement({
    contact,
    ...window,
    openingCents: 0,
    invoices,
    payments: [],
    now: new Date("2026-04-06T01:00:00Z"),
    zone: "America/New_York",
  });
  expect(stillTheFifthInNewYork.overdueCents).toBe(0);
});

test("a customer who is fully paid up is not shown as overdue", () => {
  // The late invoice was settled, so the arrears figure has to come down with
  // the balance — a paid customer told they are overdue calls the business.
  const statement = buildStatement({
    contact,
    ...window,
    openingCents: 0,
    invoices: [
      {
        number: "INV-0040",
        kind: "invoice",
        issueDate: new Date("2026-01-05"),
        dueDate: new Date("2026-02-05"),
        totalCents: 30_00,
      },
    ],
    payments: [
      {
        receivedAt: new Date("2026-02-20"),
        amountCents: 30_00,
        invoiceNumber: "INV-0040",
      },
    ],
    now: new Date("2026-03-10"),
  });

  expect(statement.closingCents).toBe(0);
  expect(statement.overdueCents).toBe(0);
});

// ---------------------------------------------------------------------------
// The route
// ---------------------------------------------------------------------------

/**
 * The statement route, against a real organization's invoices and payments.
 *
 * `money`'s invoice routes register beside the bundle, the way an instance
 * runs them — raising and paying the invoices a statement reads is their job,
 * not this module's. `money` is imported by path rather than statically: a
 * static import of another package's source pulls it into this build's project
 * references, and `tsc -b` starts writing build output into that package's
 * source tree.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `statements-${suffix}@example.test`;
const app = createModuleApp();

let orgId: string;
let headers: Headers;
let contactId: string;

beforeAll(async () => {
  registerForTest(proAccounting, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  registerForTest(money, app);

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Statements ${suffix}`, slug: `statements-${suffix}` },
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
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  if (entries.length > 0) {
    await db.delete(schema.journalLines).where(
      inArray(
        schema.journalLines.entryId,
        entries.map((e) => e.id),
      ),
    );
  }
  const invoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  if (invoices.length > 0) {
    await db.delete(schema.invoiceLines).where(
      inArray(
        schema.invoiceLines.invoiceId,
        invoices.map((i) => i.id),
      ),
    );
  }
  for (const [table, column] of [
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.payments, schema.payments.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.contacts, schema.contacts.organizationId],
    [schema.documentCounters, schema.documentCounters.organizationId],
    [schema.documentTaxes, schema.documentTaxes.organizationId],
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

  if (planted.length) await dropOrganization(...planted);
});

test("a statement shows what the customer was asked for, and nothing else", async () => {
  // Its own customer, because the statement is the whole account.
  const [statementContact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Statement Ltd",
      email: "ap@statement.test",
    })
    .returning();
  const who = statementContact?.id ?? "";

  const raise = async (
    description: string,
    unitPrice: number,
    status = "open",
  ) => {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId: who,
        currency: "USD",
        status,
        lines: [{ description, quantity: 1, unitPrice, taxRateBp: 0 }],
      }),
    });
    const { invoice } = (await res.json()) as {
      invoice: { id: string; number: string };
    };
    return invoice;
  };

  const sent = await raise("Delivered work", 400_00);
  await app.request(`http://localhost/api/invoices/${sent.id}/payments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ amountCents: 150_00, method: "bank" }),
  });

  // Never sent, so nobody has been asked for it. It must not appear.
  const draft = await raise("Not yet sent", 999_00, "draft");

  const res = await app.request(
    `http://localhost/api/invoicing/statements/${who}`,
    { headers },
  );
  expect(res.status).toBe(200);
  const { statement } = (await res.json()) as {
    statement: {
      rows: { reference: string; amountCents: number }[];
      closingCents: number;
    };
  };

  expect(statement.rows.map((r) => r.reference)).toEqual([
    sent.number,
    sent.number,
  ]);
  expect(statement.rows.some((r) => r.reference === draft.number)).toBe(false);
  expect(statement.closingCents).toBe(250_00);
});

test("the statement opens as a page a customer can read", async () => {
  /*
   * `?format=html` is the branch the invoice screen's "statement" link
   * actually opens — a customer on the phone is sent the page, not the JSON —
   * so this is the shape worth pinning: a real document, with the lines and
   * the closing figure a person would check against their own records.
   */
  const [company] = await db
    .insert(schema.companies)
    .values({
      organizationId: orgId,
      name: "Page Holdings Inc.",
      address: "800 boul. René-Lévesque O",
      city: "Montréal",
      state: "QC",
      postcode: "H3B 1X9",
      country: "CA",
    })
    .returning();
  const [reader] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Page & Co <Chesham>",
      email: "ap@page.test",
      companyId: company?.id,
    })
    .returning();
  const who = reader?.id ?? "";

  const raised = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId: who,
      currency: "USD",
      status: "open",
      lines: [
        {
          description: "Delivered work",
          quantity: 1,
          unitPrice: 400_00,
          taxRateBp: 0,
        },
      ],
    }),
  });
  const { invoice } = (await raised.json()) as {
    invoice: { id: string; number: string };
  };
  await app.request(`http://localhost/api/invoices/${invoice.id}/payments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ amountCents: 150_00, method: "bank" }),
  });

  const res = await app.request(
    `http://localhost/api/invoicing/statements/${who}?format=html`,
    { headers },
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/html");

  const page = await res.text();
  expect(page).toContain("Statement of account");
  // Escaped, not raw: the name carries the characters that would otherwise
  // open a tag in a document the business emails out.
  expect(page).toContain("Page &amp; Co &lt;Chesham&gt;");
  expect(page).not.toContain("Page & Co <Chesham>");
  // Addressed as the invoices on it are: the company and where it is. It
  // named the contact alone.
  expect(page).toContain(
    "<br>Page Holdings Inc.<br>800 boul. René-Lévesque O<br>Montréal QC H3B 1X9<br>Canada",
  );
  // The invoice line, the payment against it, and what is still owed.
  expect(page).toContain(`Invoice ${invoice.number}`);
  expect(page).toContain(`Payment received, ${invoice.number}`);
  expect(page).toContain("$250.00");
  // The business's own identity, because the document speaks for them.
  expect(page).toContain(`Statements ${suffix}`);
});

test("a statement belongs to one business only", async () => {
  const [theirs] = await db
    .insert(schema.contacts)
    .values({
      // A real organization, because a row belonging to nobody cannot
      // exist since the foreign key landed — and what this proves is that a
      // row belonging to *somebody else* is not returned.
      organizationId: await anotherBusiness(crypto.randomUUID()),
      name: "Somebody else's customer",
    })
    .returning();

  const res = await app.request(
    `http://localhost/api/invoicing/statements/${theirs?.id}`,
    { headers },
  );
  expect(res.status).toBe(404);

  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.id, theirs?.id ?? ""));
});

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

/**
 * A payment inside the window, against an invoice raised before it.
 *
 * The commonest shape a statement has: last quarter's invoice, paid this
 * quarter. The window's payments were looked for only among the invoices
 * raised inside the window, and the opening balance counted only payments
 * received before it — so a payment that fell between the two was on neither
 * side of the statement and simply disappeared. The customer was handed a
 * document saying they still owed money they had already sent, which is the
 * one thing a statement must never do.
 */
test("a payment inside the window counts, whenever the invoice was raised", async () => {
  const [old] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Slow Payer Ltd",
      email: "ap@slow.test",
    })
    .returning();
  const who = old?.id ?? "";

  const raised = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId: who,
      currency: "USD",
      status: "open",
      // Raised well before the window this statement asks about.
      issueDate: "2026-01-10",
      lines: [
        {
          description: "January work",
          quantity: 1,
          unitPrice: 300_00,
          taxRateBp: 0,
        },
      ],
    }),
  });
  const { invoice } = (await raised.json()) as { invoice: { id: string } };

  // And paid inside it.
  await app.request(`http://localhost/api/invoices/${invoice.id}/payments`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      amountCents: 300_00,
      method: "bank",
      receivedAt: "2026-04-15",
    }),
  });

  const res = await app.request(
    `http://localhost/api/invoicing/statements/${who}?from=2026-04-01&to=2026-04-30`,
    { headers },
  );
  expect(res.status).toBe(200);
  const { statement } = (await res.json()) as {
    statement: {
      openingCents: number;
      rows: { kind: string; amountCents: number }[];
      closingCents: number;
    };
  };

  // Owed 300.00 when the window opened, paid it inside the window, owes
  // nothing at the end of it.
  expect(statement.openingCents).toBe(300_00);
  expect(statement.rows.filter((r) => r.kind === "payment")).toHaveLength(1);
  expect(statement.closingCents).toBe(0);
});

/**
 * And an invoice dated exactly on the window's first day is one invoice.
 *
 * The opening balance took everything up to and including `from`, and the
 * window took everything from `from` onwards — so a document issued at that
 * instant was in both, and the customer was asked for it twice. Invisible
 * unless somebody picks a boundary that lands on a real document's date,
 * which is precisely what a quarter-end statement does.
 */
test("an invoice on the window's first day is counted once", async () => {
  const [edge] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Boundary Ltd",
      email: "ap@boundary.test",
    })
    .returning();
  const who = edge?.id ?? "";

  await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId: who,
      currency: "USD",
      status: "open",
      issueDate: "2026-07-01",
      lines: [
        {
          description: "First of the quarter",
          quantity: 1,
          unitPrice: 100_00,
          taxRateBp: 0,
        },
      ],
    }),
  });

  const res = await app.request(
    `http://localhost/api/invoicing/statements/${who}?from=2026-07-01&to=2026-09-30`,
    { headers },
  );
  const { statement } = (await res.json()) as {
    statement: { openingCents: number; closingCents: number };
  };
  expect(statement.openingCents).toBe(0);
  expect(statement.closingCents).toBe(100_00);
});

/**
 * A statement is in one currency.
 *
 * Every document went into one running balance, so a customer billed 100.00
 * in dollars and 200.00 in euros was asked for 300.00 of whichever currency
 * came first.
 */
test("a statement adds up one currency, not two", async () => {
  const [mixed] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Two Currencies Ltd" })
    .returning();
  const who = mixed?.id ?? "";
  await app.request("http://localhost/api/accounting/currencies", {
    method: "POST",
    headers,
    body: JSON.stringify({
      code: "EUR",
      rateMicro: 1_100_000,
      asOf: "2024-01-01",
    }),
  });
  for (const [currency, unitPrice] of [
    ["USD", 100_00],
    ["EUR", 200_00],
  ] as const) {
    const res = await app.request("http://localhost/api/invoices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        contactId: who,
        currency,
        status: "open",
        lines: [{ description: "Work", quantity: 1, unitPrice, taxRateBp: 0 }],
      }),
    });
    expect(res.status).toBeLessThan(300);
  }

  const read = async (currency: string) =>
    (
      (await (
        await app.request(
          `http://localhost/api/invoicing/statements/${who}?currency=${currency}`,
          { headers },
        )
      ).json()) as { statement: { closingCents: number; currency: string } }
    ).statement;
  expect(await read("USD")).toMatchObject({
    currency: "USD",
    closingCents: 100_00,
  });
  expect(await read("EUR")).toMatchObject({
    currency: "EUR",
    closingCents: 200_00,
  });
});

/**
 * A date or a refusal. `new Date("soon")` is an Invalid Date, and the window
 * built from it was nobody's.
 */
test("a statement refuses a window it cannot read", async () => {
  for (const query of ["from=soon", "to=2026-13-45"]) {
    const res = await app.request(
      `http://localhost/api/invoicing/statements/${contactId}?${query}`,
      { headers },
    );
    expect([query, res.status]).toEqual([query, 400]);
  }
});

test("a statement writes its dates the way the business's invoices do, and carries both Quebec numbers", () => {
  const statement = buildStatement({
    contact: { id: "c", name: "François Côté", email: null },
    from: new Date("2026-09-08T00:00:00Z"),
    to: new Date("2026-12-07T00:00:00Z"),
    currency: "CAD",
    invoices: [],
    payments: [],
    openingCents: 0,
  });
  const montreal = statementPage(statement, {
    name: "Charcuterie",
    countryCode: "CA",
    taxId: "123456789RT0001",
    qstNumber: "1234567890TQ0001",
  });
  // Month first in North America, as the invoice prints "Dec 7, 2026".
  expect(montreal).toContain("Sep 8, 2026");
  expect(montreal).not.toContain("8 Sept 2026");
  expect(montreal).toContain("GST/HST: 123456789RT0001");
  expect(montreal).toContain("QST: 1234567890TQ0001");

  const york = statementPage(statement, { name: "York", countryCode: "GB" });
  expect(york).toContain("8 Sept 2026");
});

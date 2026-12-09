import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, schema } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  ledgerRows,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { flatRateVatReturn, vatReturn } from "@sentrello/db/tax";
import { saleTaxesFor, taxAccountFor } from "@sentrello/db/tax-places";
import type { SentrelloEnv } from "@sentrello/module-sdk";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import invoicing from "./index";
import { usFilingReport } from "./us-filing";

/**
 * A credit note that credits a taxed sale must give the tax back too.
 *
 * The sale posted Dr Receivable / Cr Income / Cr Tax Payable, band by band.
 * The credit is that entry with its sides swapped, in proportion to what is
 * being credited — because the filing figures for every regime this product
 * sells into are read off those tax accounts, and a credit that debits income
 * for the gross amount leaves the tax in the return for ever. A business that
 * refunded a taxed sale would over-report and over-pay, to HMRC, to a US
 * state, to the CRA alike.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `credit-notes-${suffix}@example.test`;
const app = new Hono<SentrelloEnv>();

let orgId: string;
let headers: Headers;
let contactId: string;

beforeAll(async () => {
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

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Credit Notes ${suffix}`, slug: `credit-notes-${suffix}` },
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
    .values({ organizationId: orgId, name: "Byrne & Co", email: "x@b.test" })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  contactId = contact.id;
});

afterAll(async () => {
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
    [schema.documentTaxes, schema.documentTaxes.organizationId],
    [schema.taxDefinitions, schema.taxDefinitions.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.contacts, schema.contacts.organizationId],
    [schema.documentCounters, schema.documentCounters.organizationId],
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

async function invoiceOf(lines: unknown[]) {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, currency: "USD", lines }),
  });
  expect(res.status).toBe(201);
  return (
    (await res.json()) as { invoice: typeof schema.invoices.$inferSelect }
  ).invoice;
}

async function creditOf(invoiceId: string, amountCents?: number) {
  const res = await app.request(
    `http://localhost/api/invoices/${invoiceId}/credit`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(amountCents === undefined ? {} : { amountCents }),
    },
  );
  expect(res.status).toBe(201);
  return (
    (await res.json()) as {
      creditNote: typeof schema.invoices.$inferSelect;
    }
  ).creditNote;
}

/** The journal lines behind one source, with their account codes. */
async function linesFor(source: string) {
  const [entry] = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, source),
      ),
    );
  if (!entry) throw new Error(`no journal entry for ${source}`);
  return db
    .select({
      code: schema.accounts.code,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(eq(schema.journalLines.entryId, entry.id));
}

const debitOn = (lines: { code: string; debitCents: number }[], code: string) =>
  lines
    .filter((l) => l.code === code)
    .reduce((sum, l) => sum + l.debitCents, 0);
const balanced = (lines: { debitCents: number; creditCents: number }[]) => {
  const debits = lines.reduce((s, l) => s + l.debitCents, 0);
  const credits = lines.reduce((s, l) => s + l.creditCents, 0);
  expect(debits).toBe(credits);
  return debits;
};

async function makeTax(body: Record<string, unknown>) {
  const res = await app.request("http://localhost/api/invoicing/taxes", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { tax: { id: string } }).tax.id;
}

test("a full credit of a taxed invoice reverses net and tax, to the cent", async () => {
  // £100 + 20% VAT. A bare rate posts its tax to 2200, as UK VAT always has.
  const invoice = await invoiceOf([
    {
      description: "Design",
      quantity: 1,
      unitPrice: 10_000,
      taxRatePpm: 200_000,
    },
  ]);
  expect(invoice.taxCents).toBe(2000);

  const note = await creditOf(invoice.id);

  // The document itself carries the split, not just the ledger.
  expect(note.subtotalCents).toBe(10_000);
  expect(note.taxCents).toBe(2000);
  expect(note.totalCents).toBe(12_000);

  // The sale's entry with its sides swapped: Dr Income, Dr VAT, Cr AR.
  const lines = await linesFor(`credit-note:${note.id}`);
  expect(balanced(lines)).toBe(12_000);
  expect(debitOn(lines, "4000")).toBe(10_000);
  expect(debitOn(lines, "2200")).toBe(2000);
  expect(lines.find((l) => l.code === "1100")?.creditCents).toBe(12_000);

  // And the note freezes its own tax band, the way the sale did — the US
  // filing and the tax summary both read documents band by band.
  const bands = await db
    .select()
    .from(schema.documentTaxes)
    .where(
      and(
        eq(schema.documentTaxes.organizationId, orgId),
        eq(schema.documentTaxes.documentType, "invoice"),
        eq(schema.documentTaxes.documentId, note.id),
      ),
    );
  expect(bands).toHaveLength(1);
  expect(bands[0]?.taxCents).toBe(2000);
  expect(bands[0]?.taxableCents).toBe(10_000);
});

test("a partial credit reverses a proportionate share and still balances", async () => {
  // $100 at 8.75%: tax 875, total 10875. Crediting 5000 of it is a share
  // that does not divide evenly — the band rounds on its own and the net
  // takes the remainder, so the document still credits exactly 5000.
  const invoice = await invoiceOf([
    {
      description: "Fittings",
      quantity: 1,
      unitPrice: 10_000,
      taxRatePpm: 87_500,
    },
  ]);
  expect(invoice.totalCents).toBe(10_875);

  const first = await creditOf(invoice.id, 5000);
  // round(875 × 5000 / 10875) = 402
  expect(first.taxCents).toBe(402);
  expect(first.subtotalCents).toBe(4598);
  const firstLines = await linesFor(`credit-note:${first.id}`);
  expect(balanced(firstLines)).toBe(5000);
  expect(debitOn(firstLines, "2200")).toBe(402);
  expect(debitOn(firstLines, "4000")).toBe(4598);

  // Crediting the rest gives back the rest: over both notes the whole of
  // the tax has come back out, not a cent more or less.
  const second = await creditOf(invoice.id, 5875);
  expect(second.taxCents).toBe(875 - 402);
  const secondLines = await linesFor(`credit-note:${second.id}`);
  expect(balanced(secondLines)).toBe(5875);
  expect(first.taxCents + second.taxCents).toBe(875);
});

test("a credit against a GST+PST sale unwinds both taxes to their own accounts", async () => {
  const gstId = await makeTax({ name: "GST 5%", ratePpm: 50_000 });
  const pstId = await makeTax({ name: "PST 7%", ratePpm: 70_000 });

  const invoice = await invoiceOf([
    {
      description: "Cabinets",
      quantity: 1,
      unitPrice: 10_000,
      taxDefinitionIds: [gstId, pstId],
    },
  ]);
  expect(invoice.taxCents).toBe(500 + 700);

  // Half of it back: half of each tax, to the account each was collected on.
  const note = await creditOf(invoice.id, 5600);
  expect(note.taxCents).toBe(250 + 350);
  const lines = await linesFor(`credit-note:${note.id}`);
  expect(balanced(lines)).toBe(5600);
  expect(debitOn(lines, `2200-${gstId.slice(0, 8)}`)).toBe(250);
  expect(debitOn(lines, `2200-${pstId.slice(0, 8)}`)).toBe(350);
  expect(debitOn(lines, "4000")).toBe(5000);
});

test("a credit against an untaxed sale invents no tax", async () => {
  const invoice = await invoiceOf([
    {
      description: "Zero-rated export",
      quantity: 1,
      unitPrice: 8000,
      taxRatePpm: 0,
    },
  ]);
  expect(invoice.taxCents).toBe(0);

  const note = await creditOf(invoice.id);
  expect(note.taxCents).toBe(0);
  const lines = await linesFor(`credit-note:${note.id}`);
  expect(balanced(lines)).toBe(8000);
  expect(debitOn(lines, "4000")).toBe(8000);
  expect(lines.some((l) => l.code.startsWith("2200"))).toBe(false);
});

test("an invoice cannot be credited past its total, however many notes it takes", async () => {
  // Each note alone stayed under the cap, so two full-value credits both
  // passed — an invoice credited for twice what it was ever worth.
  const invoice = await invoiceOf([
    { description: "Signage", quantity: 1, unitPrice: 5000, taxRatePpm: 0 },
  ]);
  await creditOf(invoice.id);

  const again = await app.request(
    `http://localhost/api/invoices/${invoice.id}/credit`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  expect(again.status).toBe(400);
  expect(((await again.json()) as { error: string }).error).toContain(
    "already been credited in full",
  );

  // And a partial history counts too: 3000 then 2500 is more than 5000.
  const second = await invoiceOf([
    { description: "Signage", quantity: 1, unitPrice: 5000, taxRatePpm: 0 },
  ]);
  await creditOf(second.id, 3000);
  const over = await app.request(
    `http://localhost/api/invoices/${second.id}/credit`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 2500 }) },
  );
  expect(over.status).toBe(400);
  // What is left of it can still be credited.
  await creditOf(second.id, 2000);
});

test("a credit with no amount, after part credits, is for what is left", async () => {
  // It asked for the whole invoice again, and was refused for exceeding it.
  // The screen sends the remainder itself; a script had to work it out.
  const invoice = await invoiceOf([
    { description: "Signage", quantity: 1, unitPrice: 5000, taxRatePpm: 0 },
  ]);
  await creditOf(invoice.id, 3000);
  await creditOf(invoice.id, 500);
  const rest = await creditOf(invoice.id);
  expect(rest.totalCents).toBe(1500);

  // And then there is nothing left, which is said in those words.
  const again = await app.request(
    `http://localhost/api/invoices/${invoice.id}/credit`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  expect(again.status).toBe(400);
  expect(((await again.json()) as { error: string }).error).toContain(
    "already been credited in full",
  );
});

test("crediting settles the invoice, and says credited rather than paid", async () => {
  const invoice = await invoiceOf([
    { description: "Survey", quantity: 1, unitPrice: 10_000, taxRatePpm: 0 },
  ]);
  expect(invoice.status).toBe("open");

  const first = await creditOf(invoice.id, 4000);
  // The credit note is its own document with its own status; what happens to
  // the invoice it credits must not leak onto it.
  expect(first.status).toBe("open");
  const [partway] = await db
    .select({ status: schema.invoices.status })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  // Partly credited is still owed, the same word as partly paid — the
  // balance, not the status, says how the settled part was settled.
  expect(partway?.status).toBe("partial");

  await creditOf(invoice.id, 6000);
  const [settled] = await db
    .select({ status: schema.invoices.status })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  // Fully credited is fully settled — nobody owes anything and the reminder
  // job must stop chasing — but nobody paid it either, and an invoice that
  // says "paid" when no money ever arrived is a false statement to whoever
  // reads it. Settled entirely by credit has its own word.
  expect(settled?.status).toBe("credited");
});

test("part paid then credited for the rest reads paid, with the same books", async () => {
  const invoice = await invoiceOf([
    { description: "Repairs", quantity: 1, unitPrice: 10_000, taxRatePpm: 0 },
  ]);
  const res = await app.request(
    `http://localhost/api/invoices/${invoice.id}/payments`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 4000 }) },
  );
  expect(res.status).toBe(201);

  /*
   * The balance is zero but money did change hands, and the status reads
   * `paid` on purpose. `credited` is reserved for settlement where nothing
   * arrived — that is the claim the word makes — and stamping it on an
   * invoice the customer partly paid would erase real takings from the
   * screen the way `paid` used to invent them. The detail screen carries
   * the split (paid −4000, credited −6000), so the mixed history is stated
   * rather than squeezed into one word.
   */
  const note = await creditOf(invoice.id, 6000);
  const [settled] = await db
    .select({ status: schema.invoices.status })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(settled?.status).toBe("paid");

  // Presentation only: the credit note posts exactly what it posted before
  // this status existed — Dr Income / Cr Receivable for the amount credited.
  const lines = await linesFor(`credit-note:${note.id}`);
  expect(balanced(lines)).toBe(6000);
  expect(debitOn(lines, "4000")).toBe(6000);
  expect(lines.find((l) => l.code === "1100")?.creditCents).toBe(6000);
});

test("a credited invoice keeps its place in the lists and figures", async () => {
  const invoice = await invoiceOf([
    { description: "Awning", quantity: 1, unitPrice: 5000, taxRatePpm: 0 },
  ]);
  await creditOf(invoice.id);

  // It sits with the settled invoices rather than vanishing: an unrecognised
  // status that no tab claims is an invoice nobody can find again.
  const paidTab = (await (
    await app.request("http://localhost/api/invoices?tab=paid", { headers })
  ).json()) as { invoices: { id: string; status: string }[] };
  const listed = paidTab.invoices.find((i) => i.id === invoice.id);
  expect(listed?.status).toBe("credited");

  // And out of everything that means "still owed".
  for (const tab of ["unpaid", "overdue"]) {
    const body = (await (
      await app.request(`http://localhost/api/invoices?tab=${tab}`, {
        headers,
      })
    ).json()) as { invoices: { id: string }[] };
    expect(body.invoices.some((i) => i.id === invoice.id)).toBe(false);
  }

  // The tab counts agree with the tabs.
  const { counts } = (await (
    await app.request("http://localhost/api/invoices/counts", { headers })
  ).json()) as { counts: Record<string, number> };
  expect(counts.paid).toBeGreaterThanOrEqual(1);

  // The detail screen: settled by credit, nothing due, and the two kinds of
  // settlement reported apart.
  const detail = (await (
    await app.request(`http://localhost/api/invoices/${invoice.id}`, {
      headers,
    })
  ).json()) as {
    computedStatus: string;
    balanceDue: number;
    paidCents: number;
    creditedCents: number;
  };
  expect(detail.computedStatus).toBe("credited");
  expect(detail.balanceDue).toBe(0);
  expect(detail.paidCents).toBe(0);
  expect(detail.creditedCents).toBe(5000);
});

test("a partly credited invoice is owed exactly the uncredited part", async () => {
  const invoice = await invoiceOf([
    { description: "Decking", quantity: 1, unitPrice: 8000, taxRatePpm: 0 },
  ]);
  await creditOf(invoice.id, 3000);

  const detail = (await (
    await app.request(`http://localhost/api/invoices/${invoice.id}`, {
      headers,
    })
  ).json()) as { computedStatus: string; balanceDue: number };
  expect(detail.computedStatus).toBe("partial");
  expect(detail.balanceDue).toBe(5000);

  const unpaid = (await (
    await app.request("http://localhost/api/invoices?tab=unpaid", { headers })
  ).json()) as { invoices: { id: string; balanceCents: number }[] };
  expect(unpaid.invoices.find((i) => i.id === invoice.id)?.balanceCents).toBe(
    5000,
  );
});

test("a credited invoice cannot then be voided — the books already carry the reversal", async () => {
  const invoice = await invoiceOf([
    { description: "Gates", quantity: 1, unitPrice: 5000, taxRatePpm: 0 },
  ]);
  await creditOf(invoice.id);

  // Voiding would reverse the sale's entry a second time, on top of the
  // credit note that already reversed it — income invented downwards.
  const res = await app.request(
    `http://localhost/api/invoices/${invoice.id}/void`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(409);
});

/**
 * Voiding a credit note undoes the credit, in the books and on the invoice.
 *
 * The void reversed `invoice:<id>`, and a credit note posts under
 * `credit-note:<id>` — so nothing was reversed and the credit stayed in the
 * ledger. And the invoice it credited still read `credited`, settled, while
 * every balance worked out from its documents said the customer owed it all
 * again: a debt on the aging report that the invoice list called paid.
 */
test("voiding a credit note reverses it and puts the debt back on the invoice", async () => {
  const invoice = await invoiceOf([
    { description: "Fence", quantity: 1, unitPrice: 10_000, taxRatePpm: 0 },
  ]);
  const note = await creditOf(invoice.id);

  const res = await app.request(
    `http://localhost/api/invoices/${note.id}/void`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(200);

  // Dr Income / Cr Receivable, and then its opposite: nothing left behind.
  const [entry] = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `credit-note:${note.id}`),
      ),
    );
  if (!entry) throw new Error("the credit note posted nothing");
  const reversal = await linesFor(`reversal:${entry.id}`);
  expect(balanced(reversal)).toBe(10_000);
  expect(reversal.find((l) => l.code === "4000")?.creditCents).toBe(10_000);
  expect(debitOn(reversal, "1100")).toBe(10_000);

  const [after] = await db
    .select({ status: schema.invoices.status })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(after?.status).toBe("open");

  // And the invoice can be credited again, for the whole of it.
  await creditOf(invoice.id);
});

/**
 * A credit note is what the business owes, so no payment is taken on one.
 *
 * Its balance read as its total and the payment box took money against it:
 * Dr Cash / Cr Receivable, the customer charged again on the document that
 * gave them money back — and the note, paid, could then never be voided.
 */
test("a payment cannot be recorded against a credit note", async () => {
  const invoice = await invoiceOf([
    { description: "Hedge", quantity: 1, unitPrice: 4000, taxRatePpm: 0 },
  ]);
  const note = await creditOf(invoice.id);
  const res = await app.request(
    `http://localhost/api/invoices/${note.id}/payments`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 4000 }) },
  );
  expect(res.status).toBe(409);
  const payments = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, note.id));
  expect(payments).toHaveLength(0);
});

test("a payment and a credit agree about what is still owed", async () => {
  const invoice = await invoiceOf([
    { description: "Callout", quantity: 1, unitPrice: 10_000, taxRatePpm: 0 },
  ]);
  await creditOf(invoice.id, 5000);

  // Paying the uncredited remainder settles it — the payments route counts
  // the credit, rather than keeping its own idea of what was owed.
  const res = await app.request(
    `http://localhost/api/invoices/${invoice.id}/payments`,
    { method: "POST", headers, body: JSON.stringify({ amountCents: 5000 }) },
  );
  expect(res.status).toBe(201);
  const paid = (await res.json()) as { status: string; balanceDue: number };
  expect(paid.status).toBe("paid");
  expect(paid.balanceDue).toBe(0);
});

test("a credited sale falls out of the US filing figures, for its jurisdiction", async () => {
  const ksId = await makeTax({
    name: "Kansas state tax",
    ratePpm: 65_000,
    jurisdiction: "US-KS",
  });
  const invoice = await invoiceOf([
    {
      description: "Shelving",
      quantity: 1,
      unitPrice: 10_000,
      taxDefinitionIds: [ksId],
    },
  ]);
  expect(invoice.taxCents).toBe(650);

  const year = new Date().getUTCFullYear();
  const from = new Date(`${year}-01-01T00:00:00Z`);
  const to = new Date(`${year}-12-31T23:59:59Z`);
  const before = await usFilingReport(orgId, from, to);
  const ksBefore = before.jurisdictions.find((j) => j.jurisdiction === "US-KS");
  if (!ksBefore) throw new Error("no US-KS figures before the credit");

  const note = await creditOf(invoice.id);
  expect(note.taxCents).toBe(650);

  // Both columns of the filing fall — the documents and the books — and
  // they still agree, which is the check an accountant runs before filing.
  const after = await usFilingReport(orgId, from, to);
  const ks = after.jurisdictions.find((j) => j.jurisdiction === "US-KS");
  if (!ks) throw new Error("no US-KS figures after the credit");
  expect(ks.taxCents).toBe(ksBefore.taxCents - 650);
  expect(ks.taxableCents).toBe(ksBefore.taxableCents - 10_000);
  expect(ks.ledgerTaxCents).toBe(ksBefore.ledgerTaxCents - 650);
  expect(ks.ledgerTaxCents).toBe(ks.taxCents);
});

test("a credited sale reduces the UK VAT return boxes, standard and flat rate", async () => {
  const invoice = await invoiceOf([
    {
      description: "Fit-out",
      quantity: 1,
      unitPrice: 20_000,
      taxRatePpm: 200_000,
    },
  ]);
  expect(invoice.totalCents).toBe(24_000);

  const before = vatReturn(await ledgerRows(orgId, {}));
  const flatBefore = flatRateVatReturn(await ledgerRows(orgId, {}), 145_000);

  // A partial credit: half the invoice. Box 1 falls by the tax share alone,
  // box 6 by the net alone — a credit that pulled the gross out of income
  // would understate turnover by its own tax.
  const note = await creditOf(invoice.id, 12_000);
  expect(note.taxCents).toBe(2000);

  const rows = await ledgerRows(orgId, {});
  const after = vatReturn(rows);
  expect(after.vatDueSales).toBe(before.vatDueSales - 2000);
  expect(after.totalValueSalesExVAT).toBe(before.totalValueSalesExVAT - 10_000);

  // Flat rate reads gross turnover: the whole 12,000 comes off box 6, and
  // box 1 is the sector percentage of what is left.
  const flat = flatRateVatReturn(rows, 145_000);
  expect(flat.totalValueSalesExVAT).toBe(
    flatBefore.totalValueSalesExVAT - 12_000,
  );
  expect(flat.vatDueSales).toBe(
    Math.round((flat.totalValueSalesExVAT * 145_000) / 1_000_000),
  );
});

/**
 * A sale through the Shop or the till is on the US filing, under its state.
 *
 * It has no invoice and so no tax band, and the report found its jurisdictions
 * in invoice bands only: a New York till sale posted to New York's own account
 * was in no jurisdiction, and — no longer on the shared account — not even
 * named as unassigned. Its tax is what it posted; its taxable sales that tax at
 * the rate; a refund takes its share back.
 */
test("a till sale and its refund are on the US filing under their state", async () => {
  const year = new Date().getUTCFullYear();
  const from = new Date(`${year}-01-01T00:00:00Z`);
  const to = new Date(`${year}-12-31T23:59:59Z`);
  const before = await usFilingReport(orgId, from, to);
  const ny = (r: typeof before) =>
    r.jurisdictions.find((j) => j.jurisdiction === "US-NY");

  const [tax] =
    (await saleTaxesFor(orgId, { country: "US", region: "NY" }, 88_750)) ?? [];
  if (!tax) throw new Error("NY should be named");
  const owed = await taxAccountFor(orgId, tax);
  const cash = await ensureAccount(orgId, CORE_ACCOUNTS.cash);
  const income = await ensureAccount(orgId, CORE_ACCOUNTS.salesIncome);
  await postJournalEntry(orgId, "Till sale", `shop-order:ny-${orgId}`, [
    { accountId: cash, debitCents: 10_888 },
    { accountId: income, creditCents: 10_000 },
    { accountId: owed, creditCents: 888 },
  ]);
  await postJournalEntry(orgId, "Refund", `shop-refund:ny-${orgId}:5444`, [
    { accountId: income, debitCents: 5_000 },
    { accountId: owed, debitCents: 444 },
    { accountId: cash, creditCents: 5_444 },
  ]);

  const after = await usFilingReport(orgId, from, to);
  const was = ny(before);
  const now = ny(after);
  expect((now?.taxCents ?? 0) - (was?.taxCents ?? 0)).toBe(444);
  expect((now?.taxableCents ?? 0) - (was?.taxableCents ?? 0)).toBe(5_003);
  // The books and the filing agree, as they do for invoices.
  expect(now?.ledgerTaxCents).toBe(now?.taxCents);
  expect(after.unbandedCents).toBe(before.unbandedCents);
});

/**
 * A rate added by hand with the jurisdiction left blank still collects tax.
 *
 * Charged beside another rate it posts to its own account, and the filing
 * report finds its lines by jurisdiction and its leftover on the shared
 * account: so a city's $2.00 beside the state's $6.25 was on no line and in
 * no warning, and the business filed short. It is listed by the rate's name,
 * net of what a credit note gave back, and naming the place puts all of it
 * on that line.
 */
test("tax under a rate with no jurisdiction is listed, then moves to its line", async () => {
  const year = new Date().getUTCFullYear();
  const from = new Date(`${year}-01-01T00:00:00Z`);
  const to = new Date(`${year}-12-31T23:59:59Z`);
  const before = await usFilingReport(orgId, from, to);
  const line = (r: typeof before, jurisdiction: string) =>
    r.jurisdictions.find((j) => j.jurisdiction === jurisdiction);
  expect(line(before, "US-TX")).toBeUndefined();

  const stateId = await makeTax({
    name: "Texas state 6.25%",
    ratePpm: 62_500,
    jurisdiction: "US-TX",
  });
  const cityId = await makeTax({ name: "Austin city 2%", ratePpm: 20_000 });
  const invoice = await invoiceOf([
    {
      description: "Shelving",
      quantity: 1,
      unitPrice: 10_000,
      taxDefinitionIds: [stateId, cityId],
    },
  ]);
  expect(invoice.taxCents).toBe(625 + 200);
  // A fifth of it credited: $20.00 of goods, $1.25 and $0.40 of the taxes.
  const note = await creditOf(invoice.id, 2_165);
  expect(note.taxCents).toBe(165);

  const out = await usFilingReport(orgId, from, to);
  // Beside the blank rates the tests above left, which it does not disturb.
  const city = (r: typeof before) =>
    r.unplacedRates.filter((u) => u.definitionId === cityId);
  const rest = (r: typeof before) =>
    r.unplacedRates.filter((u) => u.definitionId !== cityId);
  expect(city(out)).toEqual([
    { definitionId: cityId, name: "Austin city 2%", collectedCents: 160 },
  ]);
  expect(rest(out)).toEqual(before.unplacedRates);
  // In no other figure: the state's line has the state's tax alone, and the
  // shared account's warning has not moved.
  expect(line(out, "US-TX")?.taxCents).toBe(500);
  expect(line(out, "US-TX")?.ledgerTaxCents).toBe(500);
  expect(line(out, "US-TX-AUSTIN")).toBeUndefined();
  expect(out.unbandedCents).toBe(before.unbandedCents);

  // A blank rate that is a document's only tax posts to the shared account,
  // which already warns: counted there once, and not listed a second time.
  const flatId = await makeTax({ name: "Flat 1%", ratePpm: 10_000 });
  await invoiceOf([
    {
      description: "Brackets",
      quantity: 1,
      unitPrice: 5_000,
      taxDefinitionIds: [flatId],
    },
  ]);
  const alone = await usFilingReport(orgId, from, to);
  expect(alone.unbandedCents - before.unbandedCents).toBe(50);
  expect(alone.unplacedRates).toEqual(out.unplacedRates);

  // Another business sees none of it.
  const [other] = await db
    .insert(schema.organizations)
    .values({
      id: crypto.randomUUID(),
      name: `Elsewhere ${suffix}`,
      slug: `elsewhere-${suffix}`,
      createdAt: new Date(),
    })
    .returning({ id: schema.organizations.id });
  if (!other) throw new Error("could not create the other business");
  expect((await usFilingReport(other.id, from, to)).unplacedRates).toEqual([]);
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, other.id));

  // Given its place, on the rate's row, everything it collected is on a line.
  const res = await app.request(
    `http://localhost/api/invoicing/taxes/${cityId}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ jurisdiction: "US-TX-Austin" }),
    },
  );
  expect(res.status).toBe(200);
  const placed = await usFilingReport(orgId, from, to);
  expect(placed.unplacedRates).toEqual(before.unplacedRates);
  expect(line(placed, "US-TX-AUSTIN")?.taxCents).toBe(160);
  expect(line(placed, "US-TX-AUSTIN")?.taxableCents).toBe(8_000);
  expect(line(placed, "US-TX-AUSTIN")?.ledgerTaxCents).toBe(160);
  expect(line(placed, "US-TX")?.taxCents).toBe(500);
});

test("a credit that is not a whole number of cents is refused, not rounded", async () => {
  // The screen sends integer cents; this is the route holding the same line
  // for anything else that calls it.
  const invoice = await invoiceOf([
    { description: "Signage", quantity: 1, unitPrice: 5000, taxRatePpm: 0 },
  ]);
  for (const amountCents of [150.5, "150", 0, -1]) {
    const refused = await app.request(
      `http://localhost/api/invoices/${invoice.id}/credit`,
      { method: "POST", headers, body: JSON.stringify({ amountCents }) },
    );
    expect(refused.status).toBe(400);
  }
});

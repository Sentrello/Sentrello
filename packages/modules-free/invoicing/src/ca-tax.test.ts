import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, schema } from "@sentrello/db";
import { caReturnsFor, caTaxAccountCode } from "@sentrello/db/ca-tax";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { saleTaxesFor, taxAccountFor } from "@sentrello/db/tax-places";
import type { SentrelloEnv } from "@sentrello/module-sdk";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import invoicing from "./index";

/**
 * The Canadian returns, end to end: a rate is named with its jurisdiction,
 * a sale is invoiced, and the figures land on the return the right
 * authority reads — the CRA's, Revenu Québec's, or a province's — with a
 * credit note taking back exactly what its sale put in.
 *
 * Everything here goes through the real routes and the real ledger,
 * because the property being proven is the UK return's property: what the
 * screen shows is the books' own answer, recomputed when asked.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `ca-tax-${suffix}@example.test`;
const otherEmail = `ca-tax-other-${suffix}@example.test`;
const app = new Hono<SentrelloEnv>();

let orgId: string;
let headers: Headers;
let contactId: string;
let otherOrgId: string;
let otherHeaders: Headers;

let gstId: string;
let pstId: string;
let qstId: string;

async function owner(ownerEmail: string, name: string, slug: string) {
  const signUp = await signUpAsOwner({
    email: ownerEmail,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const sessionHeaders = new Headers({
    cookie,
    "content-type": "application/json",
  });
  const org = await auth.api.createOrganization({
    body: { name, slug },
    headers: sessionHeaders,
  });
  if (!org) throw new Error("could not create organization");
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: sessionHeaders,
  });
  return { orgId: org.id, headers: sessionHeaders };
}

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

  const main = await owner(email, `CA Tax ${suffix}`, `ca-tax-${suffix}`);
  orgId = main.orgId;
  headers = main.headers;

  const other = await owner(
    otherEmail,
    `CA Tax Other ${suffix}`,
    `ca-tax-other-${suffix}`,
  );
  otherOrgId = other.orgId;
  otherHeaders = other.headers;

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Laurier Traders",
      email: "buyer@laurier.test",
    })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  contactId = contact.id;
});

afterAll(async () => {
  for (const org of [orgId, otherOrgId]) {
    const entries = await db
      .select({ id: schema.journalEntries.id })
      .from(schema.journalEntries)
      .where(eq(schema.journalEntries.organizationId, org));
    const entryIds = entries.map((e) => e.id);
    if (entryIds.length > 0) {
      await db
        .delete(schema.journalLines)
        .where(inArray(schema.journalLines.entryId, entryIds));
    }
    const invoices = await db
      .select({ id: schema.invoices.id })
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, org));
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
      await db.delete(table).where(eq(column, org));
    }
    await db.delete(schema.member).where(eq(schema.member.organizationId, org));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org));
  }
  for (const address of [email, otherEmail]) {
    const [u] = await db
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.email, address));
    if (u) {
      await db.delete(schema.session).where(eq(schema.session.userId, u.id));
      await db.delete(schema.account).where(eq(schema.account.userId, u.id));
      await db.delete(schema.user).where(eq(schema.user.id, u.id));
    }
  }
});

async function makeTax(body: Record<string, unknown>, as = headers) {
  const res = await app.request("http://localhost/api/invoicing/taxes", {
    method: "POST",
    headers: as,
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return (
    (await res.json()) as {
      tax: typeof schema.taxDefinitions.$inferSelect;
    }
  ).tax;
}

async function invoiceOf(lines: unknown[], as = headers, contact = contactId) {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers: as,
    // The organization's base currency, so every figure is 1:1 with the
    // ledger — a Canadian business would set its base to CAD and get the
    // same property.
    body: JSON.stringify({ contactId: contact, currency: "USD", lines }),
  });
  expect(res.status).toBe(201);
  return (
    (await res.json()) as { invoice: typeof schema.invoices.$inferSelect }
  ).invoice;
}

/** The journal lines behind one source, with their account codes. */
async function linesFor(source: string, org = orgId) {
  const [entry] = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, org),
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

async function accountId(code: string, name: string, type: string) {
  const [existing] = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, code),
      ),
    )
    .limit(1);
  if (existing) return existing.id;
  const [made] = await db
    .insert(schema.accounts)
    .values({ organizationId: orgId, code, name, type })
    .returning();
  if (!made) throw new Error(`could not create account ${code}`);
  return made.id;
}

test("a Canadian jurisdiction makes a rate Canadian, and PST provinces make it cost", async () => {
  const gst = await makeTax({
    name: "GST 5%",
    ratePpm: 50_000,
    jurisdiction: "ca",
  });
  expect(gst.jurisdiction).toBe("CA");
  expect(gst.regime).toBe("ca");
  // GST comes back on purchases as an input tax credit.
  expect(gst.recoverable).toBe(true);
  gstId = gst.id;

  const pst = await makeTax({
    name: "BC PST 7%",
    ratePpm: 70_000,
    jurisdiction: "ca-bc",
  });
  expect(pst.jurisdiction).toBe("CA-BC");
  expect(pst.regime).toBe("ca");
  // PST never comes back; it is part of what a purchase cost.
  expect(pst.recoverable).toBe(false);
  pstId = pst.id;

  const qst = await makeTax({
    name: "QST 9.975%",
    ratePpm: 99_750,
    jurisdiction: "CA-QC",
  });
  expect(qst.regime).toBe("ca");
  // Quebec's QST is recoverable — the ITR mirrors the ITC.
  expect(qst.recoverable).toBe(true);
  qstId = qst.id;
});

test("a GST-only sale posts to GST's own account and lands on the federal return alone", async () => {
  // $1,000 to Alberta: GST 5% and nothing provincial.
  const invoice = await invoiceOf([
    {
      description: "Consulting",
      quantity: 1,
      unitPrice: 100_000,
      taxDefinitionIds: [gstId],
    },
  ]);
  expect(invoice.taxCents).toBe(5_000);

  // A lone Canadian tax must not park on the shared account: the CRA's
  // figure is read off GST's own account, and "2200" is not on the return.
  const lines = await linesFor(`invoice:${invoice.id}`);
  expect(
    lines.find((l) => l.code === caTaxAccountCode(gstId))?.creditCents,
  ).toBe(5_000);
  expect(lines.find((l) => l.code === "2200")).toBeUndefined();

  const out = await caReturnsFor(orgId);
  expect(out.currency).toBe("USD");
  expect(out.gstHst?.line101SalesCents).toBe(100_000);
  expect(out.gstHst?.line105CollectedCents).toBe(5_000);
  expect(out.gstHst?.line109NetTaxCents).toBe(5_000);
  // QST and BC's PST were never charged, so their returns are not offered.
  expect(out.qst).toBeNull();
  expect(out.pst.find((p) => p.jurisdiction === "CA-BC")).toBeUndefined();
});

test("a GST+PST sale files to two governments: the CRA's figure and BC's never share a line", async () => {
  // $2,000 to BC: GST $100, PST $140 — two taxes on one line, two returns.
  const invoice = await invoiceOf([
    {
      description: "Cabinets",
      quantity: 1,
      unitPrice: 200_000,
      taxDefinitionIds: [gstId, pstId],
    },
  ]);
  expect(invoice.taxCents).toBe(10_000 + 14_000);

  const out = await caReturnsFor(orgId);
  expect(out.gstHst?.line105CollectedCents).toBe(5_000 + 10_000);
  const bc = out.pst.find((p) => p.jurisdiction === "CA-BC");
  expect(bc?.collectedCents).toBe(14_000);
  expect(bc?.dueCents).toBe(14_000);
  // PST is not on the federal return, and GST is not on BC's.
  expect(out.gstHst?.line109NetTaxCents).toBe(15_000);
  expect(bc?.taxes.map((t) => t.definitionId)).toEqual([pstId]);
});

test("a Quebec sale puts GST on the federal side and QST beside it, to the exact millionth", async () => {
  // $1,000 to Quebec: GST $50, QST at exactly 9.975% = $99.75 → $100 by
  // per-line rounding. The rate only survives because it is millionths.
  const invoice = await invoiceOf([
    {
      description: "Design",
      quantity: 1,
      unitPrice: 100_000,
      taxDefinitionIds: [gstId, qstId],
    },
  ]);
  expect(invoice.taxCents).toBe(5_000 + 9_975);

  const out = await caReturnsFor(orgId);
  expect(out.gstHst?.line105CollectedCents).toBe(15_000 + 5_000);
  expect(out.qst?.line205CollectedCents).toBe(9_975);
  expect(out.qst?.line209NetTaxCents).toBe(9_975);
  // QST is not GST: the federal net must not contain Quebec's tax.
  expect(out.gstHst?.line109NetTaxCents).toBe(20_000);
});

/**
 * A document saved before the federal-first order still reads federal first.
 *
 * Bands used to be written by rate, so QST sat above GST, and they are read
 * back in the order they were written. An old invoice went on printing the
 * provincial tax first beside new ones that do not. Sorted as it is read,
 * and the rows themselves are left exactly as they were.
 */
test("an invoice saved with QST above GST is read with GST first, and not rewritten", async () => {
  // The Quebec invoice above, rather than a new one: every later test in
  // this file counts the period's sales.
  const [quebec] = await db
    .select({ id: schema.documentTaxes.documentId })
    .from(schema.documentTaxes)
    .where(
      and(
        eq(schema.documentTaxes.organizationId, orgId),
        eq(schema.documentTaxes.taxDefinitionId, qstId),
      ),
    );
  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, quebec?.id ?? ""));
  if (!invoice) throw new Error("the Quebec invoice is gone");
  const ofInvoice = and(
    eq(schema.documentTaxes.documentType, "invoice"),
    eq(schema.documentTaxes.documentId, invoice.id),
  );
  // As 2.0.5 wrote them: the higher rate first.
  const saved = await db.select().from(schema.documentTaxes).where(ofInvoice);
  await db.delete(schema.documentTaxes).where(ofInvoice);
  const old = [...saved].sort((a, b) => (b.ratePpm ?? 0) - (a.ratePpm ?? 0));
  for (const { id: _id, ...band } of old) {
    await db.insert(schema.documentTaxes).values(band);
  }
  // By id: rows with no order of their own come back in whatever order the
  // table holds them, which is the point, and not something to assert on.
  const stored = async () =>
    (await db.select().from(schema.documentTaxes).where(ofInvoice))
      .map((b) => [b.id, b.name, b.taxCents].join(" "))
      .sort();
  const before = await stored();
  expect(before).toHaveLength(2);

  const names = async (path: string, as?: Headers) =>
    (
      (await (
        await app.request(`http://localhost${path}`, { headers: as })
      ).json()) as { bands?: { name: string }[]; document?: unknown }
    ).bands?.map((b) => b.name);
  expect(await names(`/api/invoices/${invoice.id}`, headers)).toEqual([
    "GST 5%",
    "QST 9.975%",
  ]);
  // The page a customer is sent, which reads the rows for itself.
  const token = crypto.randomUUID().replace(/-/g, "");
  await db
    .update(schema.invoices)
    .set({ shareToken: token, published: true })
    .where(eq(schema.invoices.id, invoice.id));
  const page = await (
    await app.request(`http://localhost/share/invoice/${token}`)
  ).text();
  await db
    .update(schema.invoices)
    .set({ shareToken: invoice.shareToken, published: invoice.published })
    .where(eq(schema.invoices.id, invoice.id));
  expect(page).toContain("QST 9.975%");
  expect(page.indexOf("GST 5%")).toBeLessThan(page.indexOf("QST 9.975%"));
  expect(await stored()).toEqual(before);

  // And a quote written the same way, which the screen that shows one reads
  // through its own route. Taken away again: later tests count the period.
  const [quote] = await db
    .insert(schema.quotes)
    .values({ organizationId: orgId, number: `QUO-old-${suffix}` })
    .returning();
  if (!quote) throw new Error("could not write a quote");
  for (const { id: _id, ...band } of old) {
    await db
      .insert(schema.documentTaxes)
      .values({ ...band, documentType: "quote", documentId: quote.id });
  }
  const quoted = await names(`/api/quotes/${quote.id}`, headers);
  await db
    .delete(schema.documentTaxes)
    .where(eq(schema.documentTaxes.documentId, quote.id));
  await db.delete(schema.quotes).where(eq(schema.quotes.id, quote.id));
  expect(quoted).toEqual(["GST 5%", "QST 9.975%"]);
});

test("input tax credits reduce GST owed; PST paid on a purchase reduces nothing", async () => {
  const expense = await accountId("5000", "Cost of Goods", "expense");
  const bank = await accountId("1000", "Bank", "asset");
  const [gstAccount] = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, caTaxAccountCode(gstId)),
      ),
    )
    .limit(1);
  if (!gstAccount) throw new Error("no GST liability account");

  // A supplier's bill: $400 of materials plus $20 GST, paid from the bank.
  await postJournalEntry(orgId, "Materials", `bill:ca-${suffix}`, [
    { accountId: expense, debitCents: 40_000 },
    { accountId: gstAccount.id, debitCents: 2_000 },
    { accountId: bank, creditCents: 42_000 },
  ]);

  const before = await caReturnsFor(orgId);
  expect(before.gstHst?.line108ItcsCents).toBe(2_000);
  expect(before.gstHst?.line109NetTaxCents).toBe(20_000 - 2_000);

  // The same purchase pattern with PST is a mis-posting — PST belongs in
  // the cost — and the province's return must refuse to net it.
  const [pstAccount] = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, caTaxAccountCode(pstId)),
      ),
    )
    .limit(1);
  if (!pstAccount) throw new Error("no PST liability account");
  await postJournalEntry(orgId, "Mis-posted PST", `bill:ca-pst-${suffix}`, [
    { accountId: expense, debitCents: 10_000 },
    { accountId: pstAccount.id, debitCents: 700 },
    { accountId: bank, creditCents: 10_700 },
  ]);

  const after = await caReturnsFor(orgId);
  const bc = after.pst.find((p) => p.jurisdiction === "CA-BC");
  expect(bc?.collectedCents).toBe(14_000);
  expect(bc?.dueCents).toBe(14_000);
  expect(bc?.taxes[0]?.paidOnPurchasesCents).toBe(0);
  // And it is not an input tax credit anywhere else either.
  expect(after.gstHst?.line108ItcsCents).toBe(2_000);
});

test("a credit note takes each tax back off the return it went onto", async () => {
  // Credit $560 of the BC sale: GST $25 and PST $35 come back, each from
  // its own return, by exactly the banded share the sale put in.
  const [sale] = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.totalCents, 224_000),
      ),
    )
    .limit(1);
  if (!sale) throw new Error("no BC sale to credit");

  const res = await app.request(
    `http://localhost/api/invoices/${sale.id}/credit`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ amountCents: 56_000 }),
    },
  );
  expect(res.status).toBe(201);
  const { creditNote } = (await res.json()) as {
    creditNote: typeof schema.invoices.$inferSelect;
  };
  expect(creditNote.taxCents).toBe(2_500 + 3_500);

  const out = await caReturnsFor(orgId);
  expect(out.gstHst?.line105CollectedCents).toBe(20_000 - 2_500);
  expect(out.gstHst?.line108ItcsCents).toBe(2_000);
  const bc = out.pst.find((p) => p.jurisdiction === "CA-BC");
  expect(bc?.collectedCents).toBe(14_000 - 3_500);
  expect(bc?.dueCents).toBe(10_500);
  expect(out.qst?.line205CollectedCents).toBe(9_975);
});

test("the ledger figures reconcile with the documents' frozen bands, tax by tax", async () => {
  const out = await caReturnsFor(orgId);
  for (const line of [
    ...(out.gstHst?.taxes ?? []),
    ...(out.qst?.taxes ?? []),
    ...out.pst.flatMap((p) => p.taxes),
  ]) {
    // Collected must equal what the documents said, to the cent — the
    // manual ITC postings above touched the purchases side, never this.
    expect(line.collectedCents).toBe(line.documentTaxCents);
  }
  // And the taxable bases are the sales the tax was charged on.
  const gstLine = out.gstHst?.taxes.find((t) => t.definitionId === gstId);
  expect(gstLine?.documentTaxableCents).toBe(
    100_000 + 200_000 + 100_000 - 50_000,
  );
});

test("another organization's Canadian figures are its own, and never leak", async () => {
  const otherGst = await makeTax(
    { name: "GST 5%", ratePpm: 50_000, jurisdiction: "CA" },
    otherHeaders,
  );
  const [otherContact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: otherOrgId,
      name: "Other Buyer",
      email: "other@buyer.test",
    })
    .returning();
  if (!otherContact) throw new Error("could not create other contact");
  await invoiceOf(
    [
      {
        description: "Elsewhere",
        quantity: 1,
        unitPrice: 77_000,
        taxDefinitionIds: [otherGst.id],
      },
    ],
    otherHeaders,
    otherContact.id,
  );

  const theirs = await caReturnsFor(otherOrgId);
  expect(theirs.gstHst?.line105CollectedCents).toBe(3_850);
  expect(theirs.pst).toHaveLength(0);
  expect(theirs.qst).toBeNull();

  // Nothing of theirs moved ours.
  const ours = await caReturnsFor(orgId);
  expect(ours.gstHst?.line105CollectedCents).toBe(17_500);
  expect(ours.gstHst?.line101SalesCents).toBe(
    100_000 + 200_000 + 100_000 - 50_000,
  );
});

test("a period bounds the return: last year's sale is not on this quarter's form", async () => {
  const out = await caReturnsFor(orgId, {
    from: new Date("2020-01-01"),
    to: new Date("2020-03-31"),
  });
  expect(out.gstHst?.line105CollectedCents).toBe(0);
  expect(out.gstHst?.line101SalesCents).toBe(0);
});

/**
 * Tax the returns cannot place, named rather than dropped.
 *
 * Every figure on a Canadian return is read from a tax definition's own
 * account — `2200-<definition>` — because Canada is three returns and a cent
 * has to know which one it belongs on. The Shop has no tax definitions: one
 * blended rate per place, so `postSale` credits the shared `2200` and none of
 * the returns can see it.
 *
 * A British Columbian or Quebec business selling through the Shop therefore
 * filed short, with nothing saying so. An understated return is worse than a
 * refused one, because it gets filed. Found 2026-09-28.
 *
 * Since 8 October a Shop or till sale names its taxes from where it was made,
 * and a rate whose parts add up — BC's 12% as GST 5 and PST 7 — goes to each
 * tax's own account. What is left on the shared account is a rate that could
 * not be named, and that is still stated and deliberately not distributed:
 * splitting it on a guess would put a wrong number on a signed declaration.
 */
test("tax collected against no named tax is reported as unplaced", async () => {
  const before = await caReturnsFor(orgId);

  /*
   * A shop-shaped sale: income and the shared tax account, no document and no
   * definition. Exactly what `postSale` writes.
   */
  const [income] = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, "4000"),
      ),
    )
    .limit(1);
  const [shared] = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, "2200"),
      ),
    )
    .limit(1);
  const [cash] = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, "1000"),
      ),
    )
    .limit(1);
  if (!income || !shared || !cash) throw new Error("no starter chart");

  // $100 of goods and $12 of British Columbia's blended rate.
  await postJournalEntry(orgId, "Shop order", `shop-order:${suffix}`, [
    { accountId: cash.id, debitCents: 11_200 },
    { accountId: income.id, creditCents: 10_000 },
    { accountId: shared.id, creditCents: 1_200 },
  ]);

  const after = await caReturnsFor(orgId);

  // Named, to the cent.
  expect(after.unbandedCents - before.unbandedCents).toBe(1_200);

  /*
   * And in none of the returns, which is the whole point: it is reported as
   * missing rather than folded into a figure somebody signs.
   */
  expect(after.gstHst?.line105CollectedCents).toBe(
    before.gstHst?.line105CollectedCents,
  );
  expect(after.qst?.line205CollectedCents).toBe(
    before.qst?.line205CollectedCents,
  );
});

/**
 * A till sale in British Columbia reaches both governments' returns, and its
 * discount comes off what was collected — never onto input tax credits.
 *
 * The sale names its taxes from where it was made. The till's discount entry
 * has Sales Discounts and the tax that came off with it and no income line, and
 * was read as a purchase: its GST counted as a credit claimed.
 */
test("a till sale in BC files to both returns, and its discount reduces what was collected", async () => {
  const before = await caReturnsFor(orgId);
  const taxes = await saleTaxesFor(
    orgId,
    { country: "CA", region: "BC" },
    120_000,
  );
  if (!taxes) throw new Error("BC's 12% should split");
  const [gst, pst] = await Promise.all(
    taxes.map((t) => taxAccountFor(orgId, t)),
  );
  const cash = await ensureAccount(orgId, CORE_ACCOUNTS.cash);
  const income = await ensureAccount(orgId, CORE_ACCOUNTS.salesIncome);
  const given = await ensureAccount(orgId, CORE_ACCOUNTS.salesDiscounts);
  if (!gst || !pst) throw new Error("no accounts");

  await postJournalEntry(orgId, "Till sale", `shop-order:bc-${suffix}`, [
    { accountId: cash, debitCents: 11_200 },
    { accountId: income, creditCents: 10_000 },
    { accountId: gst, creditCents: 500 },
    { accountId: pst, creditCents: 700 },
  ]);
  await postJournalEntry(orgId, "Discount", `pos-discount:bc-${suffix}`, [
    { accountId: given, debitCents: 1_000 },
    { accountId: gst, debitCents: 50 },
    { accountId: pst, debitCents: 70 },
    { accountId: cash, creditCents: 1_120 },
  ]);

  const after = await caReturnsFor(orgId);
  expect(
    (after.gstHst?.line105CollectedCents ?? 0) -
      (before.gstHst?.line105CollectedCents ?? 0),
  ).toBe(450);
  // Not a credit claimed on a purchase.
  expect(after.gstHst?.line108ItcsCents).toBe(
    before.gstHst?.line108ItcsCents ?? 0,
  );
  const bc = (r: typeof after) =>
    r.pst.find((p) => p.jurisdiction === "CA-BC")?.collectedCents ?? 0;
  expect(bc(after) - bc(before)).toBe(630);
  // Nothing here was left unplaced.
  expect(after.unbandedCents).toBe(before.unbandedCents);
  // And line 101 is the sale net of what was given away.
  expect(
    (after.gstHst?.line101SalesCents ?? 0) -
      (before.gstHst?.line101SalesCents ?? 0),
  ).toBe(9_000);
});

/**
 * And a sale whose tax could not be named still counts as unplaced when the
 * same entry gives a discount or pays a processor's fee. Both are typed as
 * expenses, and the entry was skipped as a purchase: the warning undercounted.
 */
test("an unplaced sale with a discount and a fee is still counted as unplaced", async () => {
  const before = await caReturnsFor(orgId);
  const cash = await ensureAccount(orgId, CORE_ACCOUNTS.cash);
  const income = await ensureAccount(orgId, CORE_ACCOUNTS.salesIncome);
  const shared = await ensureAccount(orgId, CORE_ACCOUNTS.taxPayable);
  const given = await ensureAccount(orgId, CORE_ACCOUNTS.salesDiscounts);
  const fees = await ensureAccount(orgId, CORE_ACCOUNTS.paymentFees);
  await postJournalEntry(orgId, "Shop order", `shop-order:fee-${suffix}`, [
    { accountId: cash, debitCents: 10_200 },
    { accountId: fees, debitCents: 300 },
    { accountId: given, debitCents: 1_000 },
    { accountId: income, creditCents: 10_000 },
    { accountId: shared, creditCents: 1_500 },
  ]);
  const after = await caReturnsFor(orgId);
  expect(after.unbandedCents - before.unbandedCents).toBe(1_500);
});

/**
 * A rate typed by hand with the jurisdiction left blank still collects tax.
 *
 * A Quebec business added "TVQ 9,975 %" and nothing else, charged it beside
 * GST on a $100 invoice, and the Canadian screen showed GST $5.00: no QST
 * return, and no word about the $9.98. A return is found by jurisdiction and
 * this rate has none, so it was not looked for at all.
 */
test("tax collected under a rate with no jurisdiction is on the screen, named", async () => {
  const before = await caReturnsFor(orgId);
  const tvq = await makeTax({ name: "TVQ 9,975 %", ratePpm: 99_750 });
  expect(tvq.jurisdiction).toBeNull();
  const invoice = await invoiceOf([
    {
      description: "Atelier",
      quantity: 1,
      unitPrice: 10_000,
      taxDefinitionIds: [gstId, tvq.id],
    },
  ]);
  expect(invoice.totalCents).toBe(11_498);

  const out = await caReturnsFor(orgId);
  expect(out.unplacedRates).toEqual([
    { definitionId: tvq.id, name: "TVQ 9,975 %", collectedCents: 998 },
  ]);
  // On no return until it says where it is owed.
  expect(out.qst?.line205CollectedCents).toBe(
    before.qst?.line205CollectedCents,
  );
  expect(
    (out.gstHst?.line105CollectedCents ?? 0) -
      (before.gstHst?.line105CollectedCents ?? 0),
  ).toBe(500);
  // Another business sees none of it.
  expect((await caReturnsFor(otherOrgId)).unplacedRates).toEqual([]);

  // Given its jurisdiction, everything it collected moves onto the return.
  await db
    .update(schema.taxDefinitions)
    .set({ jurisdiction: "CA-QC", regime: "ca" })
    .where(eq(schema.taxDefinitions.id, tvq.id));
  const placed = await caReturnsFor(orgId);
  expect(placed.unplacedRates).toEqual([]);
  expect(
    (placed.qst?.line205CollectedCents ?? 0) -
      (before.qst?.line205CollectedCents ?? 0),
  ).toBe(998);
});

/**
 * Rates typed by hand, in French, with the jurisdiction left blank.
 *
 * Neither names a country, so the two were ordered by rate: "TPS 5 %" picked
 * first printed under "TVQ 9,975 %" on the invoice. The name is read where
 * the jurisdiction is blank, the way a blank rate is matched to a province's
 * tax, and the saved bands are read back in the same order.
 */
test("a blank TPS prints above a blank TVQ, on the invoice and read back", async () => {
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: otherOrgId, name: "Tremblay", email: "t@t.test" })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  const tps = await makeTax({ name: "TPS 5 %", ratePpm: 50_000 }, otherHeaders);
  const tvq = await makeTax(
    { name: "TVQ 9,975 %", ratePpm: 99_750 },
    otherHeaders,
  );
  expect(tps.jurisdiction).toBeNull();
  const invoice = await invoiceOf(
    [
      {
        description: "Toilettage",
        quantity: 1,
        unitPrice: 10_000,
        taxDefinitionIds: [tps.id, tvq.id],
      },
    ],
    otherHeaders,
    contact.id,
  );
  const read = (await (
    await app.request(`http://localhost/api/invoices/${invoice.id}`, {
      headers: otherHeaders,
    })
  ).json()) as { bands: { name: string; taxCents: number }[] };
  expect(read.bands.map((b) => [b.name, b.taxCents])).toEqual([
    ["TPS 5 %", 500],
    ["TVQ 9,975 %", 998],
  ]);
});

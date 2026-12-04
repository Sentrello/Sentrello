import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import type { LedgerRow } from "@sentrello/db/ledger";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  ledgerRows,
  ledgerTotals,
  postJournalEntry,
  totalsByAccount,
} from "@sentrello/db/ledger";
import { forHmrc, vatReturn } from "@sentrello/db/tax";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";
import {
  ageBucket,
  aged,
  cashFlow,
  taxSummary,
  toCsv,
  trialBalance,
} from "./pro-reports";

/**
 * The arithmetic behind the reports, which nothing checked.
 *
 * Four of the seven Pro reports had no screen until 2026-09-05, and the suite
 * covering them asserted one thing: that they answer 404 on a Free instance.
 * Their numbers had never been tested at all — including the tax summary,
 * which is what a return is filed from. Putting a screen on a figure nobody
 * has checked is how a business files a wrong return and believes the
 * software.
 *
 * These run against rows rather than the database because that is where the
 * arithmetic lives; the HTTP tests below prove the routes reach it.
 */

let seq = 0;
function row(
  over: Partial<LedgerRow> & { code: string; type: string },
): LedgerRow {
  seq += 1;
  return {
    // One line per entry unless a test says otherwise, which is what these
    // report figures assume: they add lines up, they do not pair them.
    entryId: over.entryId ?? `entry-${seq}`,
    // No class and no location unless a test says otherwise: most lines belong
    // to the business as a whole.
    classId: over.classId ?? null,
    locationId: over.locationId ?? null,
    accountId: over.accountId ?? `acct-${over.code}`,
    name: over.name ?? `Account ${over.code}`,
    debitCents: 0,
    creditCents: 0,
    postedAt: new Date(`2026-0${(seq % 9) + 1}-01T00:00:00Z`),
    ...over,
  };
}

/** Tax charged on a sale is a credit on 2200; reclaimed or paid over is a debit. */
test("what is owed is what was charged less what was reclaimed", () => {
  const summary = taxSummary([
    row({ code: "2200", type: "liability", creditCents: 2_000 }),
    row({ code: "2200", type: "liability", creditCents: 500 }),
    row({ code: "2200", type: "liability", debitCents: 300 }),
    // Everything else on the books is none of this report's business.
    row({ code: "4000", type: "income", creditCents: 10_000 }),
    row({ code: "1000", type: "asset", debitCents: 10_000 }),
  ]);
  expect(summary.chargedCents).toBe(2_500);
  expect(summary.reclaimedCents).toBe(300);
  expect(summary.dueCents).toBe(2_200);
});

/**
 * The accounts a business with two authorities actually posts its tax to.
 *
 * A document carrying more than one named tax — GST beside a PST, standard
 * beside reduced — posts each to `2200-<definition>` rather than to the shared
 * account, and every one of those is money owed to somebody. The predicate is
 * Core's, so this is the test that the report is still asking it.
 */
test("tax on a per-authority account is counted as tax", () => {
  const summary = taxSummary([
    row({ code: "2200-gsthst", type: "liability", creditCents: 5_000 }),
    row({ code: "2200-qst", type: "liability", creditCents: 9_975 }),
    row({ code: "2200-gsthst", type: "liability", debitCents: 1_000 }),
  ]);
  expect(summary.chargedCents).toBe(14_975);
  expect(summary.reclaimedCents).toBe(1_000);
  expect(summary.dueCents).toBe(13_975);
});

/**
 * A liability account that is not the tax account must not be counted.
 *
 * The filter is on code as well as type, and a business with a loan or a
 * supplier balance has other liabilities. Counting one of them would put a
 * figure on a tax return that has nothing to do with tax.
 */
test("another liability is not tax", () => {
  const summary = taxSummary([
    row({ code: "2100", type: "liability", creditCents: 50_000 }),
    row({ code: "2200", type: "liability", creditCents: 1_000 }),
  ]);
  expect(summary.chargedCents).toBe(1_000);
  expect(summary.dueCents).toBe(1_000);
});

test("no tax at all is nought owed, not an empty report", () => {
  const summary = taxSummary([
    row({ code: "4000", type: "income", creditCents: 1 }),
  ]);
  expect(summary).toEqual({
    chargedCents: 0,
    reclaimedCents: 0,
    dueCents: 0,
  });
});

/** More reclaimed than charged is a refund due, and must not clamp to nought. */
test("reclaiming more than was charged is owed the other way", () => {
  const summary = taxSummary([
    row({ code: "2200", type: "liability", creditCents: 1_000 }),
    row({ code: "2200", type: "liability", debitCents: 4_000 }),
  ]);
  expect(summary.dueCents).toBe(-3_000);
});

/**
 * Cash flow reads the accounts money sits in, not profit.
 *
 * A profitable month with every invoice unpaid has no cash in it, which is the
 * whole reason this report exists beside the profit and loss.
 */
test("cash flow counts cash and bank accounts and nothing else", () => {
  const flow = cashFlow([
    row({ code: "1000", type: "asset", debitCents: 5_000 }),
    row({ code: "1010", type: "asset", debitCents: 2_000 }),
    // Matched by name rather than code: a business adds its own bank accounts.
    row({
      code: "1050",
      type: "asset",
      name: "Barclays Bank",
      debitCents: 1_000,
    }),
    row({ code: "1000", type: "asset", creditCents: 3_000 }),
    // Receivables are not cash. Counting them is the mistake this report
    // exists to avoid.
    row({ code: "1100", type: "asset", debitCents: 90_000 }),
  ]);
  expect(flow.inCents).toBe(8_000);
  expect(flow.outCents).toBe(3_000);
  expect(flow.netCents).toBe(5_000);
});

test("an age bucket puts a bill where a person would put it", () => {
  expect(ageBucket(0)).toBe("current");
  expect(ageBucket(-5)).toBe("current");
  expect(ageBucket(1)).toBe("days30");
  expect(ageBucket(30)).toBe("days30");
  expect(ageBucket(31)).toBe("days60");
  expect(ageBucket(60)).toBe("days60");
  expect(ageBucket(61)).toBe("days90plus");
});

/**
 * The export an accountant opens in a spreadsheet.
 *
 * A description carrying a comma or a quote is the ordinary case, not the
 * exotic one — "Repairs, parts" would silently become two columns and every
 * figure after it would land in the wrong one.
 */
test("invoices due the same day are each on exactly one page of the aging", () => {
  const rows = Array.from({ length: 9 }, (_, n) => ({
    invoiceId: `00000000-0000-4000-8000-00000000000${n}`,
    balanceDue: 100,
    baseDue: 100,
    ageDays: n < 2 ? 40 : 12,
  }));
  // Two requests, and the database owes neither of them an order.
  const first = aged(rows, "invoices", { limit: 4, offset: 0 });
  const second = aged([...rows].reverse(), "invoices", {
    limit: 4,
    offset: 4,
  });
  const third = aged(rows.slice(3).concat(rows.slice(0, 3)), "invoices", {
    limit: 4,
    offset: 8,
  });
  const seen = [first, second, third].flatMap((page) =>
    (page.invoices as { invoiceId: string }[]).map((row) => row.invoiceId),
  );
  expect(seen.length).toBe(9);
  expect(new Set(seen).size).toBe(9);
  // Oldest still first.
  expect(seen.slice(0, 2).sort()).toEqual(
    rows.slice(0, 2).map((row) => row.invoiceId),
  );
});

test("a field with a comma or a quote survives the spreadsheet", () => {
  const csv = toCsv([
    ["memo", "amount"],
    ["Repairs, parts", 1_000],
    ['He said "urgent"', 2_000],
    [null, 0],
  ]);
  const lines = csv.trim().split("\n");
  expect(lines[1]).toContain('"Repairs, parts"');
  expect(lines[2]).toContain('""urgent""');
  expect(lines).toHaveLength(4);
});

/**
 * Where the money goes, by category.
 *
 * The report a business plans from — "what do we spend on software" is not
 * answerable from a total — and the sign convention is the whole of it. An
 * expense is a debit and income is a credit, so counting both the same way
 * would report every expense as negative and every refund as spending.
 */
test("income and expenses are each counted the way their side runs", () => {
  const rows = [
    row({ code: "4000", type: "income", name: "Sales", creditCents: 10_000 }),
    // A refund against sales: income going the other way.
    row({ code: "4000", type: "income", name: "Sales", debitCents: 1_500 }),
    row({ code: "5000", type: "expense", name: "Software", debitCents: 4_000 }),
    // A credit note from a supplier: an expense going the other way.
    row({ code: "5000", type: "expense", name: "Software", creditCents: 500 }),
    row({ code: "5100", type: "expense", name: "Rent", debitCents: 20_000 }),
  ];

  const income = totalsByAccount(rows, "income");
  expect(income).toHaveLength(1);
  expect(income[0]?.balanceCents).toBe(8_500);

  const expenses = totalsByAccount(rows, "expense");
  expect(expenses.map((e) => e.name).sort()).toEqual(["Rent", "Software"]);
  expect(expenses.find((e) => e.name === "Software")?.balanceCents).toBe(3_500);
  expect(expenses.find((e) => e.name === "Rent")?.balanceCents).toBe(20_000);
});

test("an account with nothing on it is not a category", () => {
  expect(
    totalsByAccount(
      [row({ code: "1000", type: "asset", debitCents: 5 })],
      "expense",
    ),
  ).toEqual([]);
});

// ---------------------------------------------------------------------------
// The routes, against a real organization
// ---------------------------------------------------------------------------

const suffix = crypto.randomUUID().slice(0, 8);

/**
 * The real Free half beside the bundle, the way an instance runs them.
 *
 * `money` is imported by path from the sibling checkout rather than
 * statically, the same reason `banking.test.ts` does.
 */
const app = createModuleApp();

let headers: Headers;
let orgId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

/** One of this business's accounts, by code — for one already installed. */
async function accountId(code: string) {
  const [found] = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, code),
      ),
    )
    .limit(1);
  if (!found) throw new Error(`no account ${code} in this organization`);
  return found.id;
}

beforeAll(async () => {
  registerForTest(proAccounting, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  registerForTest(money, app);

  const signUp = await signUpAsOwner({
    email: `pro-reports-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Pro reports ${suffix}`, slug: `pro-reports-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Idempotent, and shared by every test below that names a standard-chart
  // code — installed once here rather than in whichever test happens to run
  // first, so none of them depend on another's having run before it.
  await post("/api/accounts/standard", {});
});

afterAll(async () => {
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  for (const entry of entries) {
    await db
      .delete(schema.journalLines)
      .where(eq(schema.journalLines.entryId, entry.id));
  }
  const bills = await db
    .select({ id: schema.bills.id })
    .from(schema.bills)
    .where(eq(schema.bills.organizationId, orgId));
  for (const bill of bills) {
    await db
      .delete(schema.billLines)
      .where(eq(schema.billLines.billId, bill.id));
  }
  const invoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  for (const invoice of invoices) {
    await db
      .delete(schema.invoiceLines)
      .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  }
  for (const t of [
    schema.journalEntries,
    schema.vendorCreditApplications,
    schema.vendorCredits,
    schema.billPayments,
    schema.bills,
    schema.payments,
    schema.invoices,
    schema.documentTaxes,
    schema.documentCounters,
    schema.securityEvents,
    schema.accounts,
    schema.ledgerSettings,
    schema.exchangeRates,
  ]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("the trial balance balances, and the aged reports add up", async () => {
  // A posted entry, so debits and credits are nonzero — a trial balance of
  // nothing is trivially balanced and would not have caught the invariant
  // failing.
  const cash = await accountId("1000");
  const income = await accountId("4000");
  await post("/api/journal/entries", {
    memo: "Trial balance fixture",
    lines: [
      { accountId: cash, debitCents: 500 },
      { accountId: income, creditCents: 500 },
    ],
  });

  const trial = (await (await req("/api/reports/trial-balance")).json()) as {
    debitCents: number;
    creditCents: number;
    balanced: boolean;
    accounts: { code: string }[];
  };
  expect(trial.balanced).toBe(true);
  expect(trial.debitCents).toBe(trial.creditCents);
  expect(trial.debitCents).toBeGreaterThan(0);

  // A real bill, approved so it is actually posted and owed — the aging
  // buckets are empty for a business with nothing outstanding, and 0 === 0
  // proves nothing about whether they add up.
  const draft = await post("/api/bills", {
    lines: [{ description: "Aged reports fixture", unitPriceCents: 1200 }],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };
  const approved = await post(`/api/bills/${bill.id}/approve`, {});
  expect(approved.status).toBe(200);

  const payable = (await (
    await req("/api/reports/accounts-payable")
  ).json()) as {
    bills: { balanceDue: number }[];
    aging: {
      current: number;
      days30: number;
      days60: number;
      days90plus: number;
    };
    totalCents: number;
  };
  expect(payable.totalCents).toBeGreaterThan(0);
  const bucketed =
    payable.aging.current +
    payable.aging.days30 +
    payable.aging.days60 +
    payable.aging.days90plus;
  expect(bucketed).toBe(payable.totalCents);
});

test("the ledger exports as a file an accountant can open", async () => {
  // A manual entry, so there is at least one line for the export to carry.
  // The standard chart installed in beforeAll already has 1000 and 4000, so
  // this reuses them rather than colliding on the code.
  const cash = await accountId("1000");
  const income = await accountId("4000");
  await post("/api/journal/entries", {
    memo: "Export fixture",
    lines: [
      { accountId: cash, debitCents: 100 },
      { accountId: income, creditCents: 100 },
    ],
  });

  const res = await req("/api/reports/export.csv");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/csv");
  const text = await res.text();
  // CRLF, and split on either: the shared builder ends lines the way Excel
  // wants them, because a bare newline is read as part of a field on some
  // platforms and the whole file opens as one long row. This test was written
  // against a copy of the builder that used `\n`, which is the sort of thing
  // a second implementation quietly gets wrong.
  const rows = text.trim().split(/\r?\n/);
  expect(rows[0]).toBe("date,account_code,account_name,type,debit,credit");
  expect(rows.length).toBeGreaterThan(1);
  // Money as decimals, the way every other export writes it.
  expect(rows[1]).toMatch(/,-?\d+\.\d{2},-?\d+\.\d{2}$/);
});

/**
 * A business in New York reads its own days, in the file and in the period.
 *
 * A bill dated the 1st is stored at midnight UTC, which is the evening of the
 * 31st there; the export printed that instant, so the file put the bill in the
 * month before. And a sale at 23:30 on 31 October is already 1 November in
 * UTC: a period bound sent with a time was read as its UTC day.
 */
test("New York: the export and its period are on the business's days", async () => {
  const cash = await accountId("1000");
  const income = await accountId("4000");
  const entry = (cents: number, at: Date, day: boolean) =>
    postJournalEntry(
      orgId,
      `New York ${cents}`,
      `probe:${crypto.randomUUID()}`,
      [
        { accountId: cash, debitCents: cents },
        { accountId: income, creditCents: cents },
      ],
      at,
      { day },
    );
  await db
    .update(schema.organizations)
    .set({ timezone: "America/New_York" })
    .where(eq(schema.organizations.id, orgId));
  try {
    await entry(7_771, new Date("2028-10-01T00:00:00.000Z"), true);
    // EDT is UTC-4: 23:30 on 31 October.
    await entry(7_772, new Date("2028-11-01T03:30:00.000Z"), false);
    await entry(7_773, new Date("2028-11-01T00:00:00.000Z"), true);

    const lines = async (query: string) =>
      (await (await req(`/api/reports/export.csv?${query}`)).text())
        .trim()
        .split(/\r?\n/)
        .slice(1)
        .filter((line) => line.startsWith("2028-") && line.includes(",1000,"))
        .map((line) => {
          const cells = line.split(",");
          return `${cells[0]} ${cells[4]}`;
        });

    expect(await lines("from=2028-10-01&to=2028-10-31")).toEqual([
      "2028-10-01 77.71",
      "2028-10-31 77.72",
    ]);
    // Not the 30th of September, where its instant falls in New York.
    expect(await lines("from=2028-09-30&to=2028-09-30")).toEqual([]);
    // 03:00 UTC on 1 November is 23:00 on the 31st there: still October.
    expect(await lines("from=2028-10-01&to=2028-11-01T03:00:00.000Z")).toEqual([
      "2028-10-01 77.71",
      "2028-10-31 77.72",
    ]);
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
  }
});

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

/**
 * Every route this group added, gone on an unentitled instance.
 *
 * `pro.test.ts`'s "none of this exists on a Free instance" covered seven of
 * these paths before the move; it never reached dimensions, custom fields,
 * currency or the journal — the same shape `fixed-assets.test.ts` found for
 * its own gate. Widened here to this group's full route list, following
 * `banking.test.ts`'s pattern: the loader never registers a `tier: "pro"`
 * bundle on an unentitled instance, so these paths do not exist there at
 * all — checked with `entitled` forced false, an entitled-then-lapsed
 * instance, since a never-entitled boot never runs `register()` at all.
 */
test("none of taxes, currency, dimensions, custom fields, journal entries or the reports exist without entitlement", async () => {
  const lapsed = registerForTest(proAccounting, createModuleApp(), () => false);
  for (const path of [
    "/api/reports/trial-balance",
    "/api/reports/cash-flow",
    "/api/reports/tax-summary",
    "/api/reports/accounts-receivable",
    "/api/reports/accounts-payable",
    "/api/reports/by-category",
    "/api/reports/vat-return",
    "/api/reports/export.csv",
    "/api/accounting/taxes/presets",
    "/api/accounting/currencies",
    "/api/dimensions",
    "/api/accounting/custom-fields",
  ]) {
    const res = await lapsed.request(`http://localhost${path}`, { headers });
    expect(res.status).toBe(404);
  }

  const posts: [string, Record<string, unknown>][] = [
    ["/api/journal/entries", { memo: "x", lines: [] }],
    ["/api/accounting/taxes/presets", { regime: "uk" }],
    ["/api/accounting/currencies", { code: "GBP", rateMicro: 1 }],
    ["/api/dimensions", { kind: "class", name: "x" }],
  ];
  for (const [path, body] of posts) {
    const res = await lapsed.request(`http://localhost${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(404);
  }
});

// ---------------------------------------------------------------------------
// The VAT return honours the scheme the business elected
// ---------------------------------------------------------------------------

/**
 * The report and the filing screen must be one arithmetic.
 *
 * This route computed the standard accrual return itself, whatever the
 * business had elected, while the filing screen honoured the election — so a
 * flat-rate business saw two disagreeing returns and no way to know which to
 * believe. The report now delegates to the accounting module's return route,
 * and these tests hold the two properties that matter: a business that
 * elected nothing gets exactly the figures this route has always produced,
 * and a business that elected a scheme gets the filing screen's figures, byte
 * for byte.
 *
 * The fixture lives in its own far-off period so the entries the other tests
 * post — dated today — cannot reach these boxes through either basis.
 */

const VAT_PERIOD = "from=2027-03-01&to=2027-03-31";
const vatPeriod = {
  from: new Date("2027-03-01"),
  // A bare `to` date means the whole of that day, the way the route reads it.
  to: new Date(new Date("2027-03-31").getTime() + 24 * 60 * 60 * 1000 - 1),
};

/**
 * A payout is not money in, and a transfer is not money out.
 *
 * Added up per account, money moved from Payments in Transit to the bank was
 * counted once arriving and once leaving, so every payout inflated both gross
 * figures — and a feed bank named "Chase Checking" was not cash at all.
 */
test("money moved between cash accounts is in neither gross figure", async () => {
  const flow = async () =>
    (await (
      await req("/api/reports/cash-flow?from=2031-01-01&to=2031-12-31")
    ).json()) as { inCents: number; outCents: number };
  const before = await flow();

  const transit = await ensureAccount(orgId, CORE_ACCOUNTS.inTransit);
  const checking = await ensureAccount(orgId, {
    code: "1077",
    name: "Chase Checking",
    type: "asset",
  });
  await db
    .update(schema.accounts)
    .set({ isBank: true })
    .where(eq(schema.accounts.id, checking));
  const on = new Date("2031-05-01T00:00:00Z");
  // A card sale into transit, then its payout to the bank.
  await postJournalEntry(
    orgId,
    "Card sale",
    "test:transit-sale",
    [
      { accountId: transit, debitCents: 5_000 },
      { accountId: await accountId("4000"), creditCents: 5_000 },
    ],
    on,
  );
  await postJournalEntry(
    orgId,
    "Payout",
    "test:transit-payout",
    [
      { accountId: checking, debitCents: 5_000 },
      { accountId: transit, creditCents: 5_000 },
    ],
    on,
  );

  const after = await flow();
  expect(after.inCents - before.inCents).toBe(5_000);
  expect(after.outCents - before.outCents).toBe(0);
});

const putScheme = (body: unknown) =>
  req("/api/accounting/vat-scheme", {
    method: "PUT",
    body: JSON.stringify(body),
  });

test("a business that elected nothing gets the standard accrual return, unchanged", async () => {
  // An invoice: £1,000 of income and £200 of VAT, unpaid for now.
  await postJournalEntry(
    orgId,
    "VAT fixture invoice",
    "test:invoice",
    [
      { accountId: await accountId("1100"), debitCents: 120_000 },
      { accountId: await accountId("4000"), creditCents: 100_000 },
      { accountId: await accountId("2200"), creditCents: 20_000 },
    ],
    new Date("2027-03-10T00:00:00Z"),
  );

  const res = await req(`/api/reports/vat-return?${VAT_PERIOD}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    boxes: Record<string, number>;
    asSubmitted: Record<string, number>;
    notCovered: string[];
  };

  // Bit for bit what this route computed before it learned about schemes:
  // the standard return over the same rows, and HMRC's rounding of it.
  const expected = vatReturn(await ledgerRows(orgId, vatPeriod));
  expect(body.boxes).toEqual({ ...expected });
  expect(body.asSubmitted).toEqual(forHmrc(expected));
  expect(body.boxes.vatDueSales).toBe(20_000);
  expect(body.boxes.totalValueSalesExVAT).toBe(100_000);

  // The two honest caveats the report has always carried are still said.
  expect(
    body.notCovered.some((n) => n.includes("Boxes 2, 8 and 9")),
  ).toBeTrue();
  expect(body.notCovered.some((n) => n.includes("Reverse charge"))).toBeTrue();
});

test("a flat-rate business's report shows the flat-rate return the filing screen shows", async () => {
  const set = await putScheme({ scheme: "flat-rate", flatRatePpm: 145_000 });
  expect(set.status).toBe(200);

  const res = await req(`/api/reports/vat-return?${VAT_PERIOD}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { boxes: Record<string, number> };

  // £1,200 gross at 14.5% = £174; nothing reclaimed, nothing in box 7, and
  // box 6 is the gross VAT-inclusive turnover — HMRC's rule for the scheme.
  expect(body.boxes.vatDueSales).toBe(17_400);
  expect(body.boxes.vatReclaimedCurrPeriod).toBe(0);
  expect(body.boxes.totalValuePurchasesExVAT).toBe(0);
  expect(body.boxes.totalValueSalesExVAT).toBe(120_000);

  // Byte for byte the filing screen's answer — the same route, read twice.
  const filing = await req(`/api/accounting/vat-return?${VAT_PERIOD}`);
  expect(body).toEqual(await filing.json());
});

test("a flat-rate election missing its percentage refuses on the report too", async () => {
  // The PUT refuses this state, so put it there directly — an older row, a
  // hand edit. A report that answers zeros because a setting is missing is
  // exactly the wrong-figures failure this route exists to prevent.
  await db
    .update(schema.ledgerSettings)
    .set({ vatScheme: "flat-rate", vatFlatRatePpm: null })
    .where(eq(schema.ledgerSettings.organizationId, orgId));

  const res = await req(`/api/reports/vat-return?${VAT_PERIOD}`);
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string };
  expect(body.error).toContain("sector percentage");
});

test("on cash accounting the report owes nothing on an invoice unpaid at period end", async () => {
  const set = await putScheme({ scheme: "standard", basis: "cash" });
  expect(set.status).toBe(200);

  // The invoice is unpaid, so the period that raised it owes nothing yet —
  // where the accrual return above owed the full £200.
  const unpaid = (await (
    await req(`/api/reports/vat-return?${VAT_PERIOD}`)
  ).json()) as { boxes: Record<string, number> };
  expect(unpaid.boxes.vatDueSales).toBe(0);
  expect(unpaid.boxes.totalValueSalesExVAT).toBe(0);

  // Paid in May: the VAT follows the money into May's return.
  await postJournalEntry(
    orgId,
    "VAT fixture receipt",
    "test:receipt",
    [
      { accountId: await accountId("1000"), debitCents: 120_000 },
      { accountId: await accountId("1100"), creditCents: 120_000 },
    ],
    new Date("2027-05-02T00:00:00Z"),
  );

  const paid = (await (
    await req("/api/reports/vat-return?from=2027-05-01&to=2027-05-31")
  ).json()) as { boxes: Record<string, number> };
  expect(paid.boxes.vatDueSales).toBe(20_000);
  expect(paid.boxes.totalValueSalesExVAT).toBe(100_000);

  // Back to the default, so nothing after this reads an election it did not
  // make.
  const reset = await putScheme({ scheme: "standard", basis: "accrual" });
  expect(reset.status).toBe(200);
});

// ---------------------------------------------------------------------------
// The aged reports and the documents they describe
// ---------------------------------------------------------------------------

/**
 * A bill settled by a supplier credit is not an aged payable.
 *
 * `vendor-credits.ts` exists because of this exact sentence — "recording
 * nothing leaves a liability that will never be settled and an aged-payables
 * report saying the business is behind on a bill it does not owe" — and then
 * the aged-payables report counted only the money. So a business that took a
 * credit note off a supplier was shown chasing itself for a debt the credit
 * had already cleared, with the figure on the one report an accountant reads
 * to decide what to pay next.
 */
test("a supplier credit comes off the aged payables", async () => {
  const expense = await accountId("6000");
  const draft = await post("/api/bills", {
    lines: [{ description: "Part credited", unitPriceCents: 5_000 }],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);

  const credit = await post("/api/vendor-credits", {
    amountCents: 2_000,
    expenseAccountId: expense,
  });
  const { credit: issued } = (await credit.json()) as {
    credit: { id: string };
  };
  const applied = await post(`/api/vendor-credits/${issued.id}/apply`, {
    billId: bill.id,
    amountCents: 2_000,
  });
  expect(applied.status).toBe(201);

  const after = (await (await req("/api/reports/accounts-payable")).json()) as {
    bills: { billId: string; balanceDue: number }[];
    aging: {
      current: number;
      days30: number;
      days60: number;
      days90plus: number;
    };
    totalCents: number;
  };
  // 50.00 billed, 20.00 credited: 30.00 is what the business still owes, and
  // it is what the bill list, the bill itself and this report all say.
  expect(after.bills.find((row) => row.billId === bill.id)?.balanceDue).toBe(
    3_000,
  );
  const bucketed =
    after.aging.current +
    after.aging.days30 +
    after.aging.days60 +
    after.aging.days90plus;
  expect(bucketed).toBe(after.totalCents);
});

/**
 * A euro bill is added to the aged payables in dollars.
 *
 * The total and the buckets summed each bill's balance as it stood, so 100.00
 * owed in euros added 100.00 to a figure printed in dollars, beside a payables
 * account in the ledger that said 110.00.
 */
test("the aged payables adds a foreign bill in the books' currency", async () => {
  type Aged = { totalCents: number; aging: Record<string, number> };
  const before = (await (
    await req("/api/reports/accounts-payable")
  ).json()) as Aged;
  await post("/api/accounting/currencies", {
    code: "EUR",
    rateMicro: 1_100_000,
    asOf: "2024-01-01",
  });
  const draft = await post("/api/bills", {
    currency: "EUR",
    lines: [{ description: "Translation", unitPriceCents: 10_000 }],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);

  const after = (await (
    await req("/api/reports/accounts-payable")
  ).json()) as Aged & { bills: { billId: string; balanceDue: number }[] };
  // The row keeps its own figure; the total is the ledger's.
  expect(after.bills.find((row) => row.billId === bill.id)?.balanceDue).toBe(
    10_000,
  );
  expect(after.totalCents - before.totalCents).toBe(11_000);
  expect(Object.values(after.aging).reduce((s, n) => s + n, 0)).toBe(
    after.totalCents,
  );
});

/**
 * And the same on the sales side: a credit note settles a debt.
 *
 * The invoice list derives its balance through `invoiceState`, which knows
 * about credit notes and about a discount taken for paying early. The aged
 * receivables report worked the balance out itself from payments alone, so
 * the two screens quoted different money for the same customer — and this is
 * the report a business chases from.
 */
test("a credit note comes off the aged receivables", async () => {
  const raise = await req("/api/invoices", {
    method: "POST",
    body: JSON.stringify({
      lines: [{ description: "Credited", quantity: 1, unitPrice: 9_000 }],
    }),
  });
  expect(raise.status).toBe(201);
  const { invoice } = (await raise.json()) as {
    invoice: { id: string; status: string };
  };
  if (invoice.status === "draft") {
    expect((await post(`/api/invoices/${invoice.id}/issue`, {})).status).toBe(
      200,
    );
  }

  const note = await post(`/api/invoices/${invoice.id}/credit`, {
    amountCents: 4_000,
    reason: "Returned",
  });
  expect(note.status).toBe(201);

  const report = (await (
    await req("/api/reports/accounts-receivable")
  ).json()) as {
    invoices: { invoiceId: string; balanceDue: number }[];
    aging: {
      current: number;
      days30: number;
      days60: number;
      days90plus: number;
    };
    totalCents: number;
  };
  // 90.00 invoiced, 40.00 credited back: 50.00 is what the customer owes, and
  // it is what the invoice list says too.
  expect(
    report.invoices.find((row) => row.invoiceId === invoice.id)?.balanceDue,
  ).toBe(5_000);
  const bucketed =
    report.aging.current +
    report.aging.days30 +
    report.aging.days60 +
    report.aging.days90plus;
  expect(bucketed).toBe(report.totalCents);
});

/**
 * A bank charge is not the bank.
 *
 * The cash-flow report recognises a second bank account by its name, because
 * a business that opens a deposit account gives it a code of its own. The
 * standard chart also ships **Bank Charges (6800)**, an expense — so every
 * fee a business had ever paid was read here as money arriving. And because
 * the charge credits Cash on the other side, the inflow and the outflow each
 * rose by the same amount and the net came out at nought: a month of fees
 * reported as a month where nothing left the bank.
 */
test("bank charges are money leaving, not a bank account", () => {
  const flow = cashFlow([
    // Dr Bank Charges 500, Cr Cash 500 — one fee, one entry.
    row({
      code: "6800",
      name: "Bank Charges",
      type: "expense",
      debitCents: 500,
    }),
    row({ code: "1000", name: "Cash", type: "asset", creditCents: 500 }),
  ]);
  expect(flow.inCents).toBe(0);
  expect(flow.outCents).toBe(500);
  expect(flow.netCents).toBe(-500);
});

/** A second bank account the business named itself still counts. */
test("a deposit account with its own code is still the bank", () => {
  const flow = cashFlow([
    row({
      code: "1020",
      name: "Bank — deposit",
      type: "asset",
      debitCents: 10_000,
    }),
  ]);
  expect(flow.inCents).toBe(10_000);
});

/**
 * The figures hold when there is more than a fixture's worth of them.
 *
 * The reports were three lists intersected in memory; they are now one query
 * each, and a faster report that disagrees with the ledger by a cent is worse
 * than a slow one. So this builds a hundred open bills with payments and
 * credits scattered across them and checks the total against the same sum
 * worked out the long way, line by line — the arithmetic the old
 * implementation did, kept here as the thing the new one has to match.
 *
 * **Ninety seconds rather than the default five, and twenty was not enough
 * either.** It takes 1.7 on an idle machine, which sounds like plenty of room
 * and is not: a test making several hundred sequential HTTP round trips is the
 * one that notices a loaded box, and the builder runs container builds beside
 * it. Twenty timed out on 3 October, was taken for a one-off, and timed out
 * again on 4 October — so the number was the thing that was wrong, twice, and a
 * margin of fifty times the idle cost is where it stops being a guess.
 *
 * What follows a timeout here looks far worse than one, which is the real cost
 * and the reason for this paragraph: the aborted request leaves `issued.id`
 * undefined, the next call posts a malformed entry, and the ledger refuses it as
 * unbalanced by a cent. "Unbalanced entry: debits 11000 != credits 11001" and
 * "value 4000000000 is out of range for integer" are both that cascade, in the
 * log of a run whose only `(fail)` line is this test. Neither is real. An hour
 * went into proving so the first time: read the `(fail)` line before the stack,
 * and if it is this test, it is the clock.
 */
test("the aged payables agrees with the long way round on a hundred bills", async () => {
  const expense = await accountId("6000");
  const made: { id: string; totalCents: number }[] = [];

  for (let i = 0; i < 100; i += 1) {
    const total = 1_000 + i * 37;
    const draft = await post("/api/bills", {
      number: `BULK-${i}`,
      lines: [{ description: `Bulk ${i}`, unitPriceCents: total }],
    });
    const { bill } = (await draft.json()) as { bill: { id: string } };
    await post(`/api/bills/${bill.id}/approve`, {});
    made.push({ id: bill.id, totalCents: total });

    // Every third bill part paid, every fifth part credited — so payments and
    // credits both land on some of the same bills, which is the case a join
    // would count twice.
    if (i % 3 === 0) {
      await post(`/api/bills/${bill.id}/payments`, {
        amountCents: 100,
        method: "bank",
      });
    }
    if (i % 5 === 0) {
      const credit = await post("/api/vendor-credits", {
        amountCents: 200,
        expenseAccountId: expense,
      });
      const { credit: issued } = (await credit.json()) as {
        credit: { id: string };
      };
      await post(`/api/vendor-credits/${issued.id}/apply`, {
        billId: bill.id,
        amountCents: 200,
      });
    }
  }

  // The same answer, worked out one bill at a time from the two tables.
  let expected = 0;
  for (const bill of made) {
    const paid = (
      await db
        .select({ amountCents: schema.billPayments.amountCents })
        .from(schema.billPayments)
        .where(eq(schema.billPayments.billId, bill.id))
    ).reduce((sum, row) => sum + row.amountCents, 0);
    const credited = (
      await db
        .select({ amountCents: schema.vendorCreditApplications.amountCents })
        .from(schema.vendorCreditApplications)
        .where(eq(schema.vendorCreditApplications.billId, bill.id))
    ).reduce((sum, row) => sum + row.amountCents, 0);
    expected += Math.max(0, bill.totalCents - paid - credited);
  }

  const report = (await (
    await req("/api/reports/accounts-payable")
  ).json()) as {
    bills: { billId: string; balanceDue: number }[];
    aging: {
      current: number;
      days30: number;
      days60: number;
      days90plus: number;
    };
    totalCents: number;
  };

  const mine = report.bills.filter((row) =>
    made.some((bill) => bill.id === row.billId),
  );
  expect(mine).toHaveLength(100);
  expect(mine.reduce((sum, row) => sum + row.balanceDue, 0)).toBe(expected);
  // And the buckets still add to the whole report, not only to this slice.
  expect(
    report.aging.current +
      report.aging.days30 +
      report.aging.days60 +
      report.aging.days90plus,
  ).toBe(report.totalCents);
}, 90_000);

/**
 * A business with two authorities has two tax accounts, and owes on both.
 *
 * Canada is not one return: GST/HST federally, QST to Revenu Québec, PST to
 * the province — so each rate carries its own liability account,
 * `2200-<definition>`, and both halves of each return meet on it. The tax
 * summary matched the code `2200` exactly, so a Canadian business was shown
 * nought charged, nought reclaimed and nought due while owing real money.
 * Nothing about it looks broken: a tax summary of zero is what a business
 * with no tax to pay would see.
 */
test("tax carried on a jurisdiction's own account is still tax", () => {
  const summary = taxSummary([
    row({
      code: "2200",
      name: "Tax Payable",
      type: "liability",
      creditCents: 1_000,
    }),
    row({
      code: "2200-a1b2c3d4",
      name: "Tax Payable — GST 5%",
      type: "liability",
      creditCents: 5_000,
    }),
    row({
      code: "2200-a1b2c3d4",
      name: "Tax Payable — GST 5%",
      type: "liability",
      debitCents: 1_500,
    }),
    row({
      code: "2200-99887766",
      name: "Tax Payable — QST 9.975%",
      type: "liability",
      creditCents: 9_975,
    }),
    // A loan is still not tax, however close its code.
    row({ code: "2100", name: "Loan", type: "liability", creditCents: 40_000 }),
  ]);
  expect(summary.chargedCents).toBe(15_975);
  expect(summary.reclaimedCents).toBe(1_500);
  expect(summary.dueCents).toBe(14_475);
});

/**
 * The same figures, grouped by the database instead of by this process.
 *
 * Core moved ledger aggregation into SQL because a statement over five years
 * of a busy business built 1,192,886 objects to produce twelve numbers. These
 * four reports are Pro's and were still reading lines, so they were the ones
 * left slow — the trial balance most of all, because it is the report an
 * accountant opens over the longest period there is.
 *
 * The ledger is the source of truth, so a faster report that disagrees with it
 * by a cent is worse than a slow one. This proves it does not: both readers
 * run in one process over the same seeded books, and every field of every
 * report is compared, over the five period shapes a report is actually asked
 * for — all time, five years, one year, one month, and as at a date.
 *
 * The seed is deliberately large in *money* as well as in rows. One account's
 * debits come to $40m, past the 2,147,483,647 cents where a 32-bit cast stops
 * answering and starts throwing: `sumCents` is what holds, and the assertion
 * below is what says so rather than leaving it to be discovered in five years.
 */
test("every Pro report reads the same figures grouped as it did line by line", async () => {
  const bank = await ensureAccount(orgId, {
    code: "1090",
    name: "Bank — deposit",
    type: "asset",
  });
  const sales = await accountId("4000");
  const tax = await ensureAccount(orgId, {
    code: "2200-equiv",
    name: "Tax Payable — equivalence",
    type: "liability",
  });
  const spend = await ensureAccount(orgId, {
    code: "6090",
    name: "Materials",
    type: "expense",
  });

  /*
   * Five years of entries, written straight in rather than posted one at a
   * time: what is under test is how they are read back, and every entry here
   * is balanced by construction so the invariant the trial balance checks
   * still means something.
   */
  const ENTRIES = 1_000;
  const start = Date.UTC(2021, 0, 1);
  const step = Math.floor((Date.UTC(2026, 0, 1) - start) / ENTRIES);
  const entryRows = Array.from({ length: ENTRIES }, (_, i) => ({
    organizationId: orgId,
    memo: `equivalence ${i}`,
    source: `equivalence:${suffix}`,
    postedAt: new Date(start + i * step),
  }));
  const written = await db
    .insert(schema.journalEntries)
    .values(entryRows)
    .returning({ id: schema.journalEntries.id });

  await db.insert(schema.journalLines).values(
    written.flatMap((entry) => [
      { entryId: entry.id, accountId: bank, debitCents: 4_000_000 },
      { entryId: entry.id, accountId: sales, creditCents: 3_300_000 },
      { entryId: entry.id, accountId: tax, creditCents: 700_000 },
      { entryId: entry.id, accountId: spend, debitCents: 1_000_000 },
      { entryId: entry.id, accountId: bank, creditCents: 1_000_000 },
    ]),
  );

  const periods: [string, Parameters<typeof ledgerRows>[1]][] = [
    ["all time", {}],
    ["five years", { from: new Date("2021-01-01T00:00:00Z") }],
    [
      "one year",
      {
        from: new Date("2023-01-01T00:00:00Z"),
        to: new Date("2023-12-31T23:59:59Z"),
      },
    ],
    [
      "one month",
      {
        from: new Date("2024-06-01T00:00:00Z"),
        to: new Date("2024-06-30T23:59:59Z"),
      },
    ],
    ["as at a date", { to: new Date("2025-03-31T23:59:59Z") }],
  ];

  for (const [what, period] of periods) {
    const lines = await ledgerRows(orgId, period);
    const grouped = await ledgerTotals(orgId, period);

    // The reader really is reading less: twelve accounts, not five thousand
    // lines. A grouped read that happened to return one row per line would
    // pass every comparison below and prove nothing.
    expect(grouped.length).toBeLessThan(lines.length);

    expect({ what, ...trialBalance(grouped) }).toEqual({
      what,
      ...trialBalance(lines),
    });
    expect({ what, ...cashFlow(grouped) }).toEqual({
      what,
      ...cashFlow(lines),
    });
    expect({ what, ...taxSummary(grouped) }).toEqual({
      what,
      ...taxSummary(lines),
    });
    for (const type of ["income", "expense", "asset", "liability"]) {
      expect([what, totalsByAccount(grouped, type)]).toEqual([
        what,
        totalsByAccount(lines, type),
      ]);
    }
    // And it still balances, which is the thing the report exists to say.
    expect(trialBalance(grouped).balanced).toBe(true);
  }

  /*
   * Past where a 32-bit cast gives up. $40m of debits on one account over five
   * years is an ordinary figure for a business turning over $8m, and it is
   * where `sum(...)::int` stops answering.
   */
  const [deposit] = (await ledgerTotals(orgId, {})).filter(
    (row) => row.accountId === bank,
  );
  expect(deposit?.debitCents).toBe(4_000_000 * ENTRIES);
  expect(deposit?.debitCents ?? 0).toBeGreaterThan(2_147_483_647);

  await db.delete(schema.journalLines).where(
    inArray(
      schema.journalLines.entryId,
      written.map((e) => e.id),
    ),
  );
  await db
    .delete(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `equivalence:${suffix}`));
});

/**
 * Six thousand open invoices in one response, for a panel that shows twelve.
 *
 * The report answered with every outstanding invoice — a megabyte and a half
 * of JSON, measured on five years of trading — and the query was never the
 * slow part of it. It is a page now, and the page says so in words: a cap the
 * caller is not told about is the failure `/api/contacts` already had, where
 * an honest `truncated: true` went unread by every screen and a picker
 * silently offered the first thousand customers.
 *
 * The figures are the whole ledger still. An aging report whose totals moved
 * when somebody turned a page would be worse than a slow one.
 */
test("receivables come back a page at a time, and say so", async () => {
  const made: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const [invoice] = await db
      .insert(schema.invoices)
      .values({
        organizationId: orgId,
        number: `AGE-${suffix}-${i}`,
        status: "open",
        issueDate: new Date(Date.now() - (i + 1) * 10 * 86_400_000),
        dueDate: new Date(Date.now() - (i + 1) * 10 * 86_400_000),
        subtotalCents: 1_000,
        taxCents: 0,
        totalCents: 1_000,
      })
      .returning();
    if (!invoice) throw new Error("could not create the invoice");
    made.push(invoice.id);
  }

  type Aged = {
    invoices: { invoiceId: string; ageDays: number }[];
    aging: Record<string, number>;
    totalCents: number;
    total: number;
    limit: number;
    offset: number;
    truncated: boolean;
    notice: string | null;
  };
  const ar = async (query = "") =>
    (await (
      await req(`/api/reports/accounts-receivable${query}`)
    ).json()) as Aged;

  const whole = await ar("?limit=1000");
  expect(whole.total).toBeGreaterThanOrEqual(8);
  expect(whole.truncated).toBe(false);
  expect(whole.notice).toBeNull();

  const page = await ar("?limit=3");
  expect(page.invoices).toHaveLength(3);
  expect(page.total).toBe(whole.total);
  expect(page.truncated).toBe(true);

  // Said in a sentence a screen prints as it stands, not a flag it has to
  // compose one from.
  expect(page.notice).toContain(`3 of ${whole.total}`);
  expect(page.notice).toContain(String(whole.total));

  // The arithmetic is the whole ledger, page or no page.
  expect(page.totalCents).toBe(whole.totalCents);
  expect(page.aging).toEqual(whole.aging);

  // Oldest first, and the next page carries on where this one stopped.
  expect(page.invoices.map((i) => i.invoiceId)).toEqual(
    whole.invoices.slice(0, 3).map((i) => i.invoiceId),
  );
  const next = await ar("?limit=3&offset=3");
  expect(next.offset).toBe(3);
  expect(next.invoices.map((i) => i.invoiceId)).toEqual(
    whole.invoices.slice(3, 6).map((i) => i.invoiceId),
  );

  // A caller asking for everything is capped at a thousand rather than obeyed.
  const greedy = await ar("?limit=99999");
  expect(greedy.limit).toBe(1000);

  await db.delete(schema.invoices).where(inArray(schema.invoices.id, made));
});

/**
 * A ledger line whose description came from a public form.
 *
 * This export is the accountant's copy of the books, and a cell beginning
 * `=` is a formula to every spreadsheet that opens it. The text in it is not
 * always the business's own: an invoice description carries into the journal,
 * and the CRM behind it is fed by a form on the business's public website.
 *
 * The guard lives in the shared builder. What this holds is that this export
 * still goes through it — it had a copy of its own until 25 September, and a
 * copy is a second set of rules to get wrong.
 */
test("a formula in the books is text by the time it reaches a spreadsheet", () => {
  const csv = toCsv([
    ["memo", "amount"],
    ["=1+1", 100],
    ["-500.25", -500],
  ]);
  expect(csv).toContain("'=1+1");
  // And the arithmetic is still arithmetic: a column of quoted negatives is a
  // column that no longer adds up, which nobody would ever notice.
  expect(csv).toContain("-500.25");
  expect(csv).not.toContain("'-500");
});

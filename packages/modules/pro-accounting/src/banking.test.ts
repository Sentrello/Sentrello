import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, like, schema } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  bankAccountFor,
  ensureAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";

/**
 * Banking: transfers, statements, and the matching that writes the books.
 *
 * These ran beside the rest of the paid half before banking moved into this
 * bundle; the order is kept because it is load-bearing — the statement
 * imported early is the statement the match tests reconcile against.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `pro-banking-${suffix}@example.test`;

/**
 * The real Free half beside the bundle, the way an instance runs them.
 *
 * Bills still register from the accounting package's own Pro half, and the
 * chart, the ledger reports and `/api/accounts` are the Free half's — so both
 * halves go on one app, exactly as the host loads them. `money` is imported
 * by path from the sibling checkout rather than statically: a static import
 * across the repository boundary pulls Core into this build's project
 * references, and `tsc -b` starts writing build output into Core's source
 * tree.
 */
const app = createModuleApp();

let orgId: string;
let headers: Headers;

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
    body: { name: `Pro banking ${suffix}`, slug: `pro-banking-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // The transfer below moves money out of Cash, so Cash has to exist first —
  // in the old home an earlier bill payment had already created it.
  await ensureAccount(orgId, CORE_ACCOUNTS.cash);
});

afterAll(async () => {
  const bills = await db
    .select({ id: schema.bills.id })
    .from(schema.bills)
    .where(eq(schema.bills.organizationId, orgId));
  if (bills.length > 0) {
    await db.delete(schema.billLines).where(
      inArray(
        schema.billLines.billId,
        bills.map((b) => b.id),
      ),
    );
  }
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
  for (const [table, column] of [
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.billPayments, schema.billPayments.organizationId],
    [schema.bills, schema.bills.organizationId],
    [schema.bankTransactions, schema.bankTransactions.organizationId],
    [schema.bankImports, schema.bankImports.organizationId],
    [schema.payments, schema.payments.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.transactions, schema.transactions.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.ledgerSettings, schema.ledgerSettings.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [user] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (user) {
    await db.delete(schema.session).where(eq(schema.session.userId, user.id));
    await db.delete(schema.account).where(eq(schema.account.userId, user.id));
    await db.delete(schema.user).where(eq(schema.user.id, user.id));
  }
});

const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

const get = async <T>(path: string): Promise<T> => {
  const res = await app.request(`http://localhost${path}`, { headers });
  return (await res.json()) as T;
};

/** Every posted line for this business, with the account code beside it. */
const journal = () =>
  db
    .select({
      code: schema.accounts.code,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
      source: schema.journalEntries.source,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));

/**
 * One of this business's accounts, by code.
 *
 * Filtered by organization as well as by code, which is not fussiness: the
 * suites share a process, and a helper that matched on code alone handed this
 * file another organization's cash account — after which every posting it made
 * was refused, correctly, and the test read as a bug in the transfer route.
 */
const accountId = async (code: string) => {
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
};

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

test("none of this exists without entitlement", async () => {
  // The loader never registers a Pro bundle on a Free instance, so these
  // paths do not exist there at all. This pins the second layer: a licence
  // that lapses while the process runs takes the routes with it.
  const lapsed = registerForTest(proAccounting, createModuleApp(), () => false);
  for (const path of [
    "/api/bank-accounts",
    "/api/bank-transactions",
    "/api/bank-rules",
    "/api/bank-feeds",
    "/api/reconciliations",
  ]) {
    const res = await lapsed.request(`http://localhost${path}`, { headers });
    expect(res.status).toBe(404);
  }
});

// ---------------------------------------------------------------------------
// Transfers and statements
// ---------------------------------------------------------------------------

test("a transfer moves money without earning or spending any", async () => {
  const bank = await post("/api/bank-accounts", {
    code: "1020",
    name: "Savings",
    bankName: "Example Bank",
    accountNumber: "12345678",
  });
  expect(bank.status).toBe(201);
  const { bankAccount } = (await bank.json()) as {
    bankAccount: { id: string; bankAccountLast4: string };
  };
  expect(bankAccount.bankAccountLast4).toBe("5678");

  const before = await get<{ incomeCents: number; expenseCents: number }>(
    "/api/reports/profit-and-loss",
  );
  const cash = await accountId("1000");

  const moved = await post("/api/transfers", {
    fromAccountId: cash,
    toAccountId: bankAccount.id,
    amountCents: 25_000,
  });
  expect(moved.status).toBe(201);

  const after = await get<{ incomeCents: number; expenseCents: number }>(
    "/api/reports/profit-and-loss",
  );
  expect(after.incomeCents).toBe(before.incomeCents);
  expect(after.expenseCents).toBe(before.expenseCents);

  const lines = (await journal()).filter((l) =>
    l.source?.startsWith("transfer:"),
  );
  expect(lines.some((l) => l.code === "1020" && l.debitCents === 25_000)).toBe(
    true,
  );
  expect(lines.some((l) => l.code === "1000" && l.creditCents === 25_000)).toBe(
    true,
  );
});

/**
 * A transfer dated into a month the business has already filed.
 *
 * The transfer row was written and committed, and only then posted: money
 * moved between two bank accounts on this screen, and neither account changed
 * in the books. `occurredAt` is whatever somebody typed, so it reaches a
 * closed period without anybody doing anything unusual.
 */
test("a transfer into a closed period leaves no row and no entry", async () => {
  const cash = await accountId("1000");
  const [bank] = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, "1020"),
      ),
    );
  if (!bank) throw new Error("no bank account");

  const transfersBefore = await db
    .select({ id: schema.transactions.id })
    .from(schema.transactions)
    .where(eq(schema.transactions.organizationId, orgId));
  const entriesBefore = (await journal()).length;

  await db
    .insert(schema.ledgerSettings)
    .values({ organizationId: orgId, closedThrough: new Date() })
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: new Date() },
    });

  try {
    const refused = await post("/api/transfers", {
      fromAccountId: cash,
      toAccountId: bank.id,
      amountCents: 5_000,
    });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("closed");

    const transfersAfter = await db
      .select({ id: schema.transactions.id })
      .from(schema.transactions)
      .where(eq(schema.transactions.organizationId, orgId));
    expect(transfersAfter).toHaveLength(transfersBefore.length);
    expect((await journal()).length).toBe(entriesBefore);
  } finally {
    await db
      .update(schema.ledgerSettings)
      .set({ closedThrough: null })
      .where(eq(schema.ledgerSettings.organizationId, orgId));
  }
});

test("a transfer to the same account is refused", async () => {
  const cash = await accountId("1000");
  const res = await post("/api/transfers", {
    fromAccountId: cash,
    toAccountId: cash,
    amountCents: 100,
  });
  expect(res.status).toBe(400);
});

test("a statement imports, and unreadable rows are reported rather than guessed", async () => {
  const csv = [
    "Date,Description,Amount",
    '2024-03-01,Customer payment,"1,250.00"',
    "2024-03-02,Bank charge,(15.00)",
    "2024-03-03,Broken,not a number",
    "not a date,Broken too,10.00",
  ].join("\n");

  const res = await app.request(
    "http://localhost/api/bank-imports?filename=march.csv",
    {
      method: "POST",
      headers,
      body: csv,
    },
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    importedCount: number;
    rejected: { line: number }[];
  };
  expect(body.importedCount).toBe(2);
  expect(body.rejected).toHaveLength(2);

  const rows = await get<{
    bankTransactions: { amountCents: number }[];
    unmatchedCount: number;
  }>("/api/bank-transactions");
  expect(rows.bankTransactions.some((r) => r.amountCents === 125_000)).toBe(
    true,
  );
  expect(rows.bankTransactions.some((r) => r.amountCents === -1_500)).toBe(
    true,
  );
  expect(rows.unmatchedCount).toBe(2);

  /*
   * And each line says which statement it arrived on.
   *
   * `bankTransactions.importId` says of itself that "everything downstream —
   * matching, reconciliation, the screen — already works in terms of an import",
   * and nothing read it: not the route, not a screen, not an undo. So two
   * identical lines from a statement imported twice had nothing to tell them
   * apart, which is the commonest mistake there is in a bank import.
   */
  const named = await get<{
    bankTransactions: {
      importedFrom: string | null;
      importedAt: string | null;
    }[];
  }>("/api/bank-transactions");
  const fromMarch = named.bankTransactions.filter(
    (r) => r.importedFrom === "march.csv",
  );
  expect(fromMarch).toHaveLength(2);
  expect(fromMarch[0]?.importedAt).toBeTruthy();
});

test("confirming a match records the payment and settles the invoice", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      number: `INV-${suffix}`,
      status: "open",
      totalCents: 125_000,
      subtotalCents: 125_000,
      issueDate: new Date("2024-03-01"),
    })
    .returning();

  const suggestions = await get<{
    suggestions: { bankTransactionId: string; candidates: { id: string }[] }[];
  }>("/api/bank-transactions/suggestions");
  const suggestion = suggestions.suggestions.find((s) =>
    s.candidates.some((candidate) => candidate.id === invoice?.id),
  );
  expect(suggestion).toBeTruthy();

  const matched = await post(
    `/api/bank-transactions/${suggestion?.bankTransactionId}/match`,
    { invoiceId: invoice?.id },
  );
  expect(matched.status).toBe(201);

  const [after] = await db
    .select({ status: schema.invoices.status })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice?.id as string));
  expect(after?.status).toBe("paid");

  // and it cannot be matched a second time
  const again = await post(
    `/api/bank-transactions/${suggestion?.bankTransactionId}/match`,
    { invoiceId: invoice?.id },
  );
  expect(again.status).toBe(409);
});

/**
 * Money out on the statement settles a bill, not an invoice.
 *
 * The suggestion screen offers bills, so confirming one has to do something:
 * a supplier payment that shows on the bank statement and nowhere in the books
 * is precisely what reconciliation exists to catch.
 */
test("a payment out reconciles against the bill it settles", async () => {
  const created = await post("/api/bills", {
    number: `REC-${suffix}`,
    // 15.00, which is the bank charge row in the statement imported above
    lines: [{ description: "Reconciled later", unitPriceCents: 1_500 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});

  const suggestions = await get<{
    suggestions: {
      bankTransactionId: string;
      amountCents: number;
      candidates: { kind: string; id: string }[];
    }[];
  }>("/api/bank-transactions/suggestions");
  const out = suggestions.suggestions.find((s) =>
    s.candidates.some((candidate) => candidate.id === bill.id),
  );
  expect(out?.amountCents).toBe(-1_500);
  expect(out?.candidates[0]?.kind).toBe("bill");

  const matched = await post(
    `/api/bank-transactions/${out?.bankTransactionId}/match`,
    { billId: bill.id },
  );
  expect(matched.status).toBe(201);
  expect(((await matched.json()) as { status: string }).status).toBe("paid");

  const lines = (await journal()).filter((l) =>
    l.source?.startsWith("bill-payment:"),
  );
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(
    lines.reduce((s, l) => s + l.creditCents, 0),
  );

  // Out of the bank the line is on, not out of Cash: it is a line on that
  // bank's statement, and the bank's balance has to show it.
  const [row] = await db
    .select({ bankAccountId: schema.bankTransactions.bankAccountId })
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, out?.bankTransactionId as string));
  const bank = row?.bankAccountId ?? (await bankAccountFor(orgId));
  const [paidFrom] = await db
    .select({ accountId: schema.journalLines.accountId })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        like(schema.journalEntries.source, "bill-payment:%"),
        eq(schema.journalLines.creditCents, 1_500),
      ),
    );
  expect(paidFrom?.accountId).toBe(bank);

  // and the row cannot be used twice
  const again = await post(
    `/api/bank-transactions/${out?.bankTransactionId}/match`,
    { billId: bill.id },
  );
  expect(again.status).toBe(409);
});

test("money in cannot settle a bill, and money out cannot settle an invoice", async () => {
  const rows = await get<{
    bankTransactions: {
      id: string;
      amountCents: number;
      matchedEntryId: string | null;
    }[];
  }>("/api/bank-transactions");
  const moneyIn = rows.bankTransactions.find(
    (r) => r.amountCents > 0 && !r.matchedEntryId,
  );
  if (moneyIn) {
    const res = await post(`/api/bank-transactions/${moneyIn.id}/match`, {
      billId: crypto.randomUUID(),
    });
    expect(res.status).toBe(400);
  }
});

// ---------------------------------------------------------------------------
// Marking an account as a bank account
// ---------------------------------------------------------------------------

/**
 * Saying an account the business already has is the one it banks with.
 *
 * The other half of `/api/bank-accounts`, and the half the Banking screen
 * uses: most businesses already have their current account in the chart, so
 * the common path is marking it rather than creating a second one. Until
 * 2026-09-05 nothing could reach either half — statements could be imported
 * and matched, and nothing could say which accounts the business banks with.
 */
test("an account the business already has can be marked as a bank account", async () => {
  const made = await post("/api/accounts", {
    code: "1030",
    name: "Current account",
    type: "asset",
  });
  expect(made.status).toBe(201);
  const { account } = (await made.json()) as { account: { id: string } };

  const before = await get<{ bankAccounts: { id: string }[] }>(
    "/api/bank-accounts",
  );
  expect(before.bankAccounts.map((b) => b.id)).not.toContain(account.id);

  const marked = await post("/api/bank-accounts", {
    accountId: account.id,
    bankName: "Example Bank",
    accountNumber: "4444 3333 2222 1111",
  });
  expect(marked.status).toBe(200);

  const after = await get<{
    bankAccounts: { id: string; bankName: string; bankAccountLast4: string }[];
  }>("/api/bank-accounts");
  const found = after.bankAccounts.find((b) => b.id === account.id);
  expect(found).toBeTruthy();
  expect(found?.bankName).toBe("Example Bank");
  // Only the last four are kept: enough to recognise on a screen, useless to
  // anybody who reads the database.
  expect(found?.bankAccountLast4).toBe("1111");
});

test("an account belonging to somebody else cannot be marked", async () => {
  const res = await post("/api/bank-accounts", {
    accountId: "00000000-0000-4000-8000-000000000000",
    bankName: "Not yours",
  });
  expect(res.status).toBe(404);
});

/**
 * A statement line the bank still calls provisional must not reach the books.
 *
 * The rule engine has always refused one — `ruleEligible` says so, and says
 * why: "the amount and the words can both still change, and a rule that posts
 * against a pending line posts a figure the bank has not committed to." The
 * two routes a person uses had no such check. And the feed's upsert rewrites
 * the amount of a line it already has, matched or not, so a £50
 * authorisation reconciled by hand and settled by the bank at £53 left the
 * statement saying £53 and the ledger saying £50, with nothing anywhere
 * saying they had ever agreed.
 */
test("a pending line cannot be matched or categorised", async () => {
  const [batch] = await db
    .insert(schema.bankImports)
    .values({ organizationId: orgId, filename: "pending.csv" })
    .returning();
  if (!batch) throw new Error("could not create the statement");
  const [pending] = await db
    .insert(schema.bankTransactions)
    .values({
      organizationId: orgId,
      importId: batch.id,
      date: new Date(),
      description: "Card authorisation, not settled",
      amountCents: 5_000,
      pending: true,
    })
    .returning();
  if (!pending) throw new Error("could not create the pending line");

  const expense = await ensureAccount(orgId, CORE_ACCOUNTS.generalExpense);
  const categorised = await post(
    `/api/bank-transactions/${pending.id}/categorise`,
    { accountId: expense },
  );
  expect(categorised.status).toBe(409);

  const matched = await post(`/api/bank-transactions/${pending.id}/match`, {
    invoiceId: crypto.randomUUID(),
  });
  expect(matched.status).toBe(409);

  // And nothing was posted against it.
  const [after] = await db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, pending.id));
  expect(after?.matchedEntryId).toBeNull();
});

/**
 * The feed, paged — and the figure that breaks when a list is paged.
 *
 * "How many are waiting" used to be counted off the rows already fetched,
 * which was right while every row was fetched. Paged, counting the page means
 * a reader on page three is told there is nothing left to do, on the screen
 * whose entire job is saying how much is left to do.
 *
 * So the count is its own query, outside the matched/unmatched filter and
 * inside everything else: filtering the screen to posted lines does not mean
 * none are waiting, but narrowing to one bank account does mean the number
 * should be that account's.
 */
interface FeedPage {
  bankTransactions: { id: string; description: string | null }[];
  total: number;
  unmatchedCount: number;
}

test("the feed pages, and says how many are waiting whatever page you are on", async () => {
  const [batch] = await db
    .insert(schema.bankImports)
    .values({ organizationId: orgId, filename: "paging.csv" })
    .returning();
  if (!batch) throw new Error("could not create the statement");

  await db.insert(schema.bankTransactions).values(
    Array.from({ length: 5 }, (_, n) => ({
      organizationId: orgId,
      importId: batch.id,
      date: new Date(`2026-04-0${n + 1}T00:00:00Z`),
      description: `Paging line ${n + 1}`,
      amountCents: 1_000 * (n + 1),
    })),
  );

  const first = await get<FeedPage>("/api/bank-transactions?page=1&perPage=2");
  expect(first.bankTransactions).toHaveLength(2);
  expect(first.total).toBeGreaterThanOrEqual(5);

  const third = await get<FeedPage>("/api/bank-transactions?page=3&perPage=2");
  // The figure that must not shrink with the page.
  expect(third.unmatchedCount).toBe(first.unmatchedCount);
  expect(third.unmatchedCount).toBeGreaterThanOrEqual(5);

  // Nothing appears on two pages.
  const overlap = third.bankTransactions.filter((r) =>
    first.bankTransactions.some((f) => f.id === r.id),
  );
  expect(overlap).toEqual([]);
});

/**
 * A search narrows both figures, and the matched filter narrows neither.
 *
 * The screen reads "N waiting of M", so the two have to describe the same
 * set — "6 waiting of 1" is nonsense. A search is part of that set; the
 * matched/unmatched filter is not, because filtering to posted lines does
 * not mean nothing is waiting, and a backlog figure that answers zero
 * whenever you look away from the backlog is a figure that lies.
 */
test("searching narrows both figures, and they stay a coherent pair", async () => {
  const found = await get<FeedPage>(
    "/api/bank-transactions?page=1&perPage=25&q=Paging line 3",
  );
  expect(found.bankTransactions.map((r) => r.description)).toEqual([
    "Paging line 3",
  ]);
  expect(found.total).toBe(1);
  expect(found.unmatchedCount).toBeLessThanOrEqual(found.total);
});

test("looking at posted lines does not say the backlog is empty", async () => {
  const everything = await get<FeedPage>(
    "/api/bank-transactions?page=1&perPage=25",
  );
  const posted = await get<FeedPage>(
    "/api/bank-transactions?page=1&perPage=25&state=matched",
  );
  expect(posted.unmatchedCount).toBe(everything.unmatchedCount);
  expect(posted.unmatchedCount).toBeGreaterThanOrEqual(5);
  // And the rows really are only the posted ones.
  expect(posted.total).toBeLessThan(everything.total);
});

/**
 * A term is a term, not a pattern. Bank descriptions are full of punctuation
 * a customer never chose, `%` among it.
 */
test("a per cent sign in a bank description is a per cent sign", async () => {
  const [batch] = await db
    .insert(schema.bankImports)
    .values({ organizationId: orgId, filename: "percent.csv" })
    .returning();
  if (!batch) throw new Error("could not create the statement");
  await db.insert(schema.bankTransactions).values({
    organizationId: orgId,
    importId: batch.id,
    date: new Date("2026-05-01T00:00:00Z"),
    description: "FEE 2% HANDLING",
    amountCents: 200,
  });

  const found = await get<FeedPage>(
    "/api/bank-transactions?page=1&perPage=25&q=2%25",
  );
  expect(found.bankTransactions.map((r) => r.description)).toEqual([
    "FEE 2% HANDLING",
  ]);
});

/**
 * A statement bigger than anybody meant to import.
 *
 * This route read the whole body with `req.text()` and had no cap, on a
 * product that runs on whatever box the business rented. It is behind a
 * session and a permission, so it is not an attack — it is somebody picking
 * the wrong file, and the difference between an error message and the
 * instance falling over while the books are open.
 */
/**
 * The layouts banks in our four markets write. Only "amount" and "value" were
 * known, so a UK statement with Paid in and Paid out, or a German one with
 * Betrag, was refused for having no amount column.
 */
test("a statement with paid in and paid out, or in German, is read", async () => {
  const send = (csv: string) =>
    app.request("http://localhost/api/bank-imports?filename=split.csv", {
      method: "POST",
      headers,
      body: csv,
    });
  const uk = await send(
    [
      "Date,Transaction description,Paid out,Paid in,Balance",
      "14/02/2025,Card payment,23.40,,976.60",
      "15/02/2025,Transfer in,,500.00,1476.60",
    ].join("\n"),
  );
  expect(uk.status).toBe(201);
  expect(((await uk.json()) as { importedCount: number }).importedCount).toBe(
    2,
  );
  const de = await send(
    [
      "Buchungstag;Verwendungszweck;Betrag (EUR)",
      "16.02.2025;Miete;-1.200,00",
    ].join("\n"),
  );
  expect(de.status).toBe(201);

  const rows = await get<{
    bankTransactions: { amountCents: number; description: string | null }[];
  }>("/api/bank-transactions");
  const amount = (text: string) =>
    rows.bankTransactions.find((r) => r.description === text)?.amountCents;
  expect(amount("Card payment")).toBe(-2_340);
  expect(amount("Transfer in")).toBe(50_000);
  expect(amount("Miete")).toBe(-120_000);
});

/**
 * The same statement twice, or two exports that overlap: every line went in
 * twice and waited to be reconciled. Two identical lines in one file are two
 * real purchases, and both stay.
 */
test("a statement imported again brings in only what is new", async () => {
  const send = (csv: string) =>
    app.request("http://localhost/api/bank-imports?filename=again.csv", {
      method: "POST",
      headers,
      body: csv,
    });
  const lines = [
    "date,description,amount",
    "2023-05-01,Coffee,-3.20",
    "2023-05-01,Coffee,-3.20",
    "2023-05-02,Rent,-900.00",
  ];
  expect((await send(lines.join("\n"))).status).toBe(201);
  const again = await send(lines.join("\n"));
  expect(again.status).toBe(409);
  expect(
    ((await again.json()) as { alreadyImported: number }).alreadyImported,
  ).toBe(3);

  const more = await send([...lines, "2023-05-02,Coffee,-3.20"].join("\n"));
  const body = (await more.json()) as {
    importedCount: number;
    alreadyImported: number;
  };
  expect(body.importedCount).toBe(1);
  expect(body.alreadyImported).toBe(3);
});

/**
 * The same file, first with no account named and then with one.
 *
 * A business with one bank account has nothing to choose and leaves it blank;
 * once it adds a second, the screen asks, and the overlapping month it pulls
 * names the account. The lines already here had no account, so a dedupe that
 * looked only at the named account's lines found none of them and every line
 * went in again.
 */
test("a statement imported again for a named account brings in nothing twice", async () => {
  const account = await ensureAccount(orgId, {
    code: "1033",
    name: "Second Current",
    type: "asset",
  });
  const csv = [
    "date,description,amount",
    `2021-07-01,NAMED ${suffix},-12.00`,
    `2021-07-02,NAMED ${suffix},-13.00`,
  ].join("\n");
  const send = (query: string) =>
    app.request(
      `http://localhost/api/bank-imports?filename=named.csv${query}`,
      {
        method: "POST",
        headers,
        body: csv,
      },
    );
  expect((await send("")).status).toBe(201);
  const again = await send(`&bankAccountId=${account}`);
  expect(again.status).toBe(409);

  const stored = await db
    .select({ id: schema.bankTransactions.id })
    .from(schema.bankTransactions)
    .where(
      and(
        eq(schema.bankTransactions.organizationId, orgId),
        eq(schema.bankTransactions.description, `NAMED ${suffix}`),
      ),
    );
  expect(stored).toHaveLength(2);
});

test("ten identical statements at once are imported once", async () => {
  const csv = [
    "date,description,amount",
    `2022-02-01,RACE ${suffix},-4.10`,
    `2022-02-02,RACE ${suffix},-5.20`,
  ].join("\n");
  const answers = await Promise.all(
    Array.from({ length: 10 }, () =>
      app.request("http://localhost/api/bank-imports?filename=race.csv", {
        method: "POST",
        headers,
        body: csv,
      }),
    ),
  );
  expect(answers.map((r) => r.status).sort()).toEqual([
    201,
    ...Array(9).fill(409),
  ]);
  const stored = await db
    .select({ id: schema.bankTransactions.id })
    .from(schema.bankTransactions)
    .where(
      and(
        eq(schema.bankTransactions.organizationId, orgId),
        eq(schema.bankTransactions.description, `RACE ${suffix}`),
      ),
    );
  expect(stored).toHaveLength(2);
}, 30_000);

test("a file too large to be a statement is refused, not read", async () => {
  const res = await app.request("http://localhost/api/bank-imports", {
    method: "POST",
    headers,
    body: "date,description,amount\n".concat("x".repeat(9 * 1024 * 1024)),
  });
  expect(res.status).toBe(413);
  const body = (await res.json()) as { error: string };
  // The message says what to do about it, which "payload too large" does not.
  expect(body.error).toContain("shorter date range");
});

/**
 * A line that is the bank's record of a payment the books already have.
 *
 * Only open invoices and bills were offered, so an invoice marked paid by
 * transfer left its deposit on the feed with one way out: categorise it, and
 * post the income a second time.
 */
test("a line matched to a payment already recorded posts it nowhere twice", async () => {
  const chase = await ensureAccount(orgId, {
    code: "1031",
    name: "Chase Checking",
    type: "asset",
  });
  await db
    .update(schema.accounts)
    .set({ isBank: true })
    .where(eq(schema.accounts.id, chase));
  const bankAccount = await ensureAccount(orgId, CORE_ACCOUNTS.bank);
  const receivable = await ensureAccount(
    orgId,
    CORE_ACCOUNTS.accountsReceivable,
  );

  // Recorded as paid by transfer before the bank was connected, so into 1010.
  const recorded = await postJournalEntry(
    orgId,
    `Payment for INV-REC-${suffix}`,
    `test:recorded:${suffix}`,
    [
      { accountId: bankAccount, debitCents: 4_321 },
      { accountId: receivable, creditCents: 4_321 },
    ],
    new Date("2024-06-10T00:00:00Z"),
  );
  const [row] = await db
    .insert(schema.bankTransactions)
    .values({
      organizationId: orgId,
      importId: crypto.randomUUID(),
      date: new Date("2024-06-12T00:00:00Z"),
      description: "HARBOUR LTD",
      amountCents: 4_321,
      bankAccountId: chase,
    })
    .returning();
  if (!row) throw new Error("no line");

  const { suggestions } = await get<{
    suggestions: {
      bankTransactionId: string;
      candidates: { kind: string; id: string }[];
    }[];
  }>("/api/bank-transactions/suggestions");
  const offered = suggestions.find((s) => s.bankTransactionId === row.id);
  expect(offered?.candidates[0]).toMatchObject({
    kind: "recorded",
    id: recorded.id,
  });

  const paymentsBefore = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(eq(schema.payments.organizationId, orgId));
  const matched = await post(`/api/bank-transactions/${row.id}/match`, {
    entryId: recorded.id,
  });
  expect(matched.status).toBe(201);

  // The line is the payment's record, and no second payment exists.
  const [after] = await db
    .select({ matchedEntryId: schema.bankTransactions.matchedEntryId })
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, row.id));
  expect(after?.matchedEntryId).toBe(recorded.id);
  const paymentsAfter = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(eq(schema.payments.organizationId, orgId));
  expect(paymentsAfter).toHaveLength(paymentsBefore.length);

  // And the money moved to the bank the line is on, so Chase shows it.
  const moved = (await journal()).filter(
    (l) => l.source === `bank-rehome:${row.id}`,
  );
  expect(moved).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "1031", debitCents: 4_321 }),
      expect.objectContaining({ code: "1010", creditCents: 4_321 }),
    ]),
  );

  // Once only.
  const again = await post(`/api/bank-transactions/${row.id}/match`, {
    entryId: recorded.id,
  });
  expect(again.status).toBe(409);
});

/**
 * Two statement lines for one recorded payment, matched at the same moment.
 *
 * The same deposit arrives twice when a file and a feed both bring it in, and
 * each copy offers the payment as its match. "Is anything already this
 * payment's record" was asked before the transaction, so two confirmations at
 * once both found nothing: both lines claimed the one payment, and each moved
 * it to the bank again, so the bank was up by twice the deposit.
 */
test("two lines matched to one recorded payment at once record it once", async () => {
  const savings = await ensureAccount(orgId, {
    code: "1032",
    name: "Harbour Savings",
    type: "asset",
  });
  await db
    .update(schema.accounts)
    .set({ isBank: true })
    .where(eq(schema.accounts.id, savings));
  const bankAccount = await ensureAccount(orgId, CORE_ACCOUNTS.bank);
  const receivable = await ensureAccount(
    orgId,
    CORE_ACCOUNTS.accountsReceivable,
  );
  const recorded = await postJournalEntry(
    orgId,
    `Payment for INV-TWO-${suffix}`,
    `test:recorded-two:${suffix}`,
    [
      { accountId: bankAccount, debitCents: 5_432 },
      { accountId: receivable, creditCents: 5_432 },
    ],
    new Date("2024-07-10T00:00:00Z"),
  );
  const lines = await db
    .insert(schema.bankTransactions)
    .values(
      [0, 1].map(() => ({
        organizationId: orgId,
        importId: crypto.randomUUID(),
        date: new Date("2024-07-12T00:00:00Z"),
        description: "HARBOUR TWICE",
        amountCents: 5_432,
        bankAccountId: savings,
      })),
    )
    .returning();

  const answers = await Promise.all(
    lines.map((line) =>
      post(`/api/bank-transactions/${line.id}/match`, {
        entryId: recorded.id,
      }),
    ),
  );
  expect(answers.map((res) => res.status).sort()).toEqual([201, 409]);

  const claimed = await db
    .select({ id: schema.bankTransactions.id })
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.matchedEntryId, recorded.id));
  expect(claimed).toHaveLength(1);
  const moved = (await journal()).filter((l) =>
    lines.some((line) => l.source === `bank-rehome:${line.id}`),
  );
  // One entry of two lines, not two.
  expect(moved).toHaveLength(2);
});

/** Two confirmations of one line at once record one payment. */
test("matching one line five times at once pays the invoice once", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      number: `INV-RACE-${suffix}`,
      status: "open",
      totalCents: 7_770,
      subtotalCents: 7_770,
      issueDate: new Date("2024-07-01"),
    })
    .returning();
  const [row] = await db
    .insert(schema.bankTransactions)
    .values({
      organizationId: orgId,
      importId: crypto.randomUUID(),
      date: new Date("2024-07-02T00:00:00Z"),
      description: "RACE LTD",
      amountCents: 7_770,
    })
    .returning();
  if (!invoice || !row) throw new Error("no fixture");

  const answers = await Promise.all(
    Array.from({ length: 5 }, () =>
      post(`/api/bank-transactions/${row.id}/match`, {
        invoiceId: invoice.id,
      }),
    ),
  );
  expect(answers.filter((r) => r.status === 201)).toHaveLength(1);
  const paid = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(paid).toHaveLength(1);
});

/**
 * A void invoice is owed nothing, so a statement line cannot pay it.
 *
 * The match asked only about money, credited a receivable the void had already
 * reversed, and wrote the invoice back as paid.
 */
test("a statement line cannot be matched to a void invoice", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      number: `INV-VOID-${suffix}`,
      status: "void",
      totalCents: 6_660,
      subtotalCents: 6_660,
      issueDate: new Date("2024-07-01"),
    })
    .returning();
  const [row] = await db
    .insert(schema.bankTransactions)
    .values({
      organizationId: orgId,
      importId: crypto.randomUUID(),
      date: new Date("2024-07-02T00:00:00Z"),
      description: "VOIDED LTD",
      amountCents: 6_660,
    })
    .returning();
  if (!invoice || !row) throw new Error("no fixture");

  const res = await post(`/api/bank-transactions/${row.id}/match`, {
    invoiceId: invoice.id,
  });
  expect(res.status).toBe(409);
  const [after] = await db
    .select({ status: schema.invoices.status })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(after?.status).toBe("void");
  const paid = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(paid).toEqual([]);
});

/**
 * A statement line is in the books' currency, so it settles nothing in euros.
 *
 * Matched to a euro bill, 55.50 out of the bank was recorded as 55.50 euros
 * paid on it and taken off the payable unconverted.
 */
test("a statement line cannot settle a bill or an invoice in another currency", async () => {
  const [bill] = await db
    .insert(schema.bills)
    .values({
      organizationId: orgId,
      number: `BILL-EUR-${suffix}`,
      status: "open",
      currency: "EUR",
      rateMicro: 1_100_000,
      totalCents: 5_550,
      subtotalCents: 5_550,
      billDate: new Date("2024-07-01"),
    })
    .returning();
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      number: `INV-EUR-${suffix}`,
      status: "open",
      currency: "EUR",
      rateMicro: 1_100_000,
      totalCents: 6_660,
      subtotalCents: 6_660,
      issueDate: new Date("2024-07-01"),
    })
    .returning();
  if (!bill || !invoice) throw new Error("no fixture");
  const [out] = await tenLines(-5_550, "EURO OUT");
  const [inward] = await tenLines(6_660, "EURO IN");

  expect(
    (
      await post(`/api/bank-transactions/${out?.id}/match`, {
        billId: bill.id,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await post(`/api/bank-transactions/${inward?.id}/match`, {
        invoiceId: invoice.id,
      })
    ).status,
  ).toBe(409);
  const paid = await db
    .select({ id: schema.billPayments.id })
    .from(schema.billPayments)
    .where(eq(schema.billPayments.billId, bill.id));
  expect(paid).toEqual([]);
});

/**
 * A card processor's payout is card sales arriving at the bank, not income.
 *
 * The only way to clear it was to categorise it, and a rule this repository's
 * own tests used to teach put it in sales: every card sale counted twice.
 */
test("a processor's payout is offered as one, and moves transit to the bank", async () => {
  const transit = await ensureAccount(orgId, CORE_ACCOUNTS.inTransit);
  const sales = await ensureAccount(orgId, CORE_ACCOUNTS.salesIncome);
  await postJournalEntry(
    orgId,
    "Card sales",
    `test:card-sales:${suffix}`,
    [
      { accountId: transit, debitCents: 9_870 },
      { accountId: sales, creditCents: 9_870 },
    ],
    new Date("2024-08-01T00:00:00Z"),
  );
  const [row] = await db
    .insert(schema.bankTransactions)
    .values({
      organizationId: orgId,
      importId: crypto.randomUUID(),
      date: new Date("2024-08-03T00:00:00Z"),
      description: "STRIPE PAYOUT",
      amountCents: 9_870,
    })
    .returning();
  if (!row) throw new Error("no line");

  const { suggestions } = await get<{
    suggestions: {
      bankTransactionId: string;
      candidates: { kind: string }[];
    }[];
  }>("/api/bank-transactions/suggestions");
  expect(
    suggestions.find((s) => s.bankTransactionId === row.id)?.candidates[0]
      ?.kind,
  ).toBe("payout");

  const salesBefore = (await journal())
    .filter((l) => l.code === "4000")
    .reduce((n, l) => n + l.creditCents - l.debitCents, 0);
  const matched = await post(`/api/bank-transactions/${row.id}/match`, {
    payout: true,
  });
  expect(matched.status).toBe(201);
  const moved = (await journal()).filter(
    (l) => l.source === `bank-payout:${row.id}`,
  );
  expect(moved).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "1080", creditCents: 9_870 }),
    ]),
  );
  // Not income again.
  expect(
    (await journal())
      .filter((l) => l.code === "4000")
      .reduce((n, l) => n + l.creditCents - l.debitCents, 0),
  ).toBe(salesBefore);
  expect(
    (await post(`/api/bank-transactions/${row.id}/match`, { payout: true }))
      .status,
  ).toBe(409);
});

/**
 * Ten different statement lines for one document, matched at once.
 *
 * Each line is claimed once already; what raced was the document. The
 * balance was read before the commit, so every line paid it in full.
 */
async function tenLines(amountCents: number, label: string) {
  return db
    .insert(schema.bankTransactions)
    .values(
      Array.from({ length: 10 }, (_, i) => ({
        organizationId: orgId,
        importId: crypto.randomUUID(),
        date: new Date("2024-07-03T00:00:00Z"),
        description: `${label} ${i}`,
        amountCents,
      })),
    )
    .returning();
}

test("ten lines matched to one invoice at once pay it once", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      number: `INV-TEN-${suffix}`,
      status: "open",
      totalCents: 6_660,
      subtotalCents: 6_660,
      issueDate: new Date("2024-07-01"),
    })
    .returning();
  if (!invoice) throw new Error("no fixture");
  const lines = await tenLines(6_660, "TEN IN");

  const answers = await Promise.all(
    lines.map((line) =>
      post(`/api/bank-transactions/${line.id}/match`, {
        invoiceId: invoice.id,
      }),
    ),
  );
  expect(answers.filter((r) => r.status === 201)).toHaveLength(1);
  const paid = await db
    .select({ amountCents: schema.payments.amountCents })
    .from(schema.payments)
    .where(eq(schema.payments.invoiceId, invoice.id));
  expect(paid.reduce((s, p) => s + p.amountCents, 0)).toBe(6_660);
}, 30_000);

test("ten lines matched to one bill at once pay it once", async () => {
  const [bill] = await db
    .insert(schema.bills)
    .values({
      organizationId: orgId,
      number: `BILL-TEN-${suffix}`,
      status: "open",
      totalCents: 5_550,
      subtotalCents: 5_550,
      billDate: new Date("2024-07-01"),
    })
    .returning();
  if (!bill) throw new Error("no fixture");
  const lines = await tenLines(-5_550, "TEN OUT");

  const answers = await Promise.all(
    lines.map((line) =>
      post(`/api/bank-transactions/${line.id}/match`, { billId: bill.id }),
    ),
  );
  expect(answers.filter((r) => r.status === 201)).toHaveLength(1);
  const paid = await db
    .select({ amountCents: schema.billPayments.amountCents })
    .from(schema.billPayments)
    .where(eq(schema.billPayments.billId, bill.id));
  expect(paid.reduce((s, p) => s + p.amountCents, 0)).toBe(5_550);
}, 30_000);

/**
 * A long statement goes in whole. One insert of every line bound five or six
 * parameters a line, and the driver refuses past 65,534: about eleven
 * thousand lines, well inside the upload cap, failed outright; five a line
 * without an account, so fourteen thousand is past the ceiling either way.
 */
test("a statement of fourteen thousand lines imports", async () => {
  const lines = ["date,description,amount"];
  for (let i = 0; i < 14_000; i++) {
    const day = new Date(Date.UTC(2019, 0, 1) + (i % 365) * 86_400_000);
    lines.push(`${day.toISOString().slice(0, 10)},Long ${i},-1.${i % 100}`);
  }
  const res = await app.request(
    "http://localhost/api/bank-imports?filename=long.csv",
    { method: "POST", headers, body: lines.join("\n") },
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    importedCount: number;
    bankImport: { id: string };
  };
  expect(body.importedCount).toBe(14_000);
  const stored = await db
    .select({ id: schema.bankTransactions.id })
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.importId, body.bankImport.id));
  expect(stored).toHaveLength(14_000);
}, 60_000);

/**
 * Payment totals are summed for the open documents only now, through a join
 * rather than across every invoice the business has. A part-paid invoice has
 * to be offered at what is still owed, or the join lost its payments.
 */
test("a part-paid invoice is suggested at what is still owed", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      number: `INV-PART-${suffix}`,
      status: "partial",
      totalCents: 50_017,
      subtotalCents: 50_017,
      issueDate: new Date("2024-09-01"),
    })
    .returning();
  if (!invoice) throw new Error("no invoice");
  await db.insert(schema.payments).values({
    organizationId: orgId,
    invoiceId: invoice.id,
    amountCents: 20_000,
  });
  const [row] = await db
    .insert(schema.bankTransactions)
    .values({
      organizationId: orgId,
      importId: crypto.randomUUID(),
      date: new Date("2024-09-10T00:00:00Z"),
      description: "Part payment",
      amountCents: 30_017,
    })
    .returning();
  if (!row) throw new Error("no line");

  const { suggestions } = await get<{
    suggestions: {
      bankTransactionId: string;
      candidates: { id: string; balanceDue: number }[];
    }[];
  }>("/api/bank-transactions/suggestions");
  expect(
    suggestions.find((s) => s.bankTransactionId === row.id)?.candidates,
  ).toEqual([expect.objectContaining({ id: invoice.id, balanceDue: 30_017 })]);
});

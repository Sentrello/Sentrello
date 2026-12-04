import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";

/**
 * Drawing a line under a year.
 *
 * Without this, "retained earnings" is a subtraction done on the spot — every
 * penny the business has ever made, recomputed on every request — and nothing
 * in the books ever says a year is finished. Closing it posts one entry that
 * empties every income and expense account into equity, so the new year starts
 * at zero because its accounts do.
 *
 * Three things have to hold or the balance sheet stops meaning anything: the
 * entry balances, the year is emptied exactly once, and closing a second year
 * does not sweep the first year's profit into equity twice.
 */
const suffix = crypto.randomUUID().slice(0, 8);

/**
 * The real Free half beside the bundle, the way an instance runs them.
 *
 * `/api/accounts` and `/api/journal/entries` are the Free half's — so both
 * register on one app, exactly as the host loads them. `money` is imported by
 * path from the sibling checkout rather than statically: a static import
 * across the repository boundary pulls Core into this build's project
 * references, and `tsc -b` starts writing build output into Core's source
 * tree.
 */
const app = createModuleApp();

let headers: Headers;
let orgId: string;
let sales = "";
let fuel = "";
let cash = "";

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

async function account(code: string, name: string, type: string) {
  const res = await post("/api/accounts", { code, name, type });
  const { account: made } = (await res.json()) as { account: { id: string } };
  return made.id;
}

/** Money earned or spent on a date, straight through the ledger. */
async function movement(
  at: string,
  income: number,
  expense: number,
): Promise<void> {
  if (income > 0) {
    await post("/api/journal/entries", {
      memo: "Sales",
      postedAt: at,
      lines: [
        { accountId: cash, debitCents: income },
        { accountId: sales, creditCents: income },
      ],
    });
  }
  if (expense > 0) {
    await post("/api/journal/entries", {
      memo: "Fuel",
      postedAt: at,
      lines: [
        { accountId: fuel, debitCents: expense },
        { accountId: cash, creditCents: expense },
      ],
    });
  }
}

async function balanceOf(accountId: string) {
  const rows = await db
    .select()
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));
  return rows
    .filter((row) => row.journal_lines.accountId === accountId)
    .reduce(
      (sum, row) =>
        sum + row.journal_lines.debitCents - row.journal_lines.creditCents,
      0,
    );
}

async function retainedAccount() {
  const [row] = await db
    .select()
    .from(schema.accounts)
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, "3200"),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

async function unlock() {
  await db
    .update(schema.ledgerSettings)
    .set({ closedThrough: null })
    .where(eq(schema.ledgerSettings.organizationId, orgId));
}

beforeAll(async () => {
  registerForTest(proAccounting, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  registerForTest(money, app);

  const signUp = await signUpAsOwner({
    email: `yearend-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `YearEnd ${suffix}`, slug: `yearend-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  cash = await account("1000", "Cash", "asset");
  sales = await account("4000", "Sales", "income");
  fuel = await account("6100", "Fuel", "expense");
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
  for (const t of [
    schema.journalEntries,
    schema.accounts,
    schema.ledgerSettings,
    schema.securityEvents,
  ]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

/**
 * The whole of it: the year is emptied and equity holds what it made.
 *
 * A new year that starts anywhere but zero is a profit and loss that has to be
 * read by subtracting last year's, which is the thing this removes.
 */
test("closing a year empties income and expenses into equity", async () => {
  await movement("2025-06-01T00:00:00Z", 10_000, 4_000);

  const preview = await post("/api/year-end/preview", {
    endsOn: "2025-12-31",
  });
  expect(preview.status).toBe(200);
  const planned = (await preview.json()) as { retainedCents: number };
  expect(planned.retainedCents).toBe(6_000);

  const closed = await post("/api/year-end/close", { endsOn: "2025-12-31" });
  expect(closed.status).toBe(201);
  const done = (await closed.json()) as { retainedCents: number };
  // The preview and the close read one function; they cannot disagree.
  expect(done.retainedCents).toBe(planned.retainedCents);

  expect(await balanceOf(sales)).toBe(0);
  expect(await balanceOf(fuel)).toBe(0);
  const retained = await retainedAccount();
  if (!retained) throw new Error("no retained earnings account");
  // Equity is a credit balance, so a profit reads negative in debit terms.
  expect(await balanceOf(retained)).toBe(-6_000);
  // And the cash is untouched: closing moves nothing the business owns.
  expect(await balanceOf(cash)).toBe(6_000);

  await unlock();
});

/**
 * A second year takes its own profit, not the first year's again.
 *
 * The commonest way to get this wrong, and it doubles equity while leaving the
 * balance sheet balanced — nothing downstream can catch it.
 */
test("closing a second year does not sweep the first year again", async () => {
  await movement("2026-03-01T00:00:00Z", 5_000, 1_000);

  const closed = await post("/api/year-end/close", { endsOn: "2026-12-31" });
  expect(closed.status).toBe(201);
  expect(
    ((await closed.json()) as { retainedCents: number }).retainedCents,
  ).toBe(4_000);

  const retained = await retainedAccount();
  if (!retained) throw new Error("no retained earnings account");
  // Six from the first year and four from the second, not sixteen.
  expect(await balanceOf(retained)).toBe(-10_000);

  await unlock();
});

test("a year cannot be closed twice", async () => {
  const again = await post("/api/year-end/close", { endsOn: "2026-12-31" });
  // Twice empties accounts that are already empty and doubles what equity
  // says the business has kept.
  expect(again.status).toBe(409);
  await unlock();
});

/**
 * Two different refusals, said apart.
 *
 * A year already closed answers that it is closed. A year *earlier* than the
 * last close is a different mistake and says so — telling somebody their 2024
 * is "already closed" when it never was sends them looking for an entry that
 * does not exist.
 */
test("a year already closed says so, and an earlier one says something else", async () => {
  const again = await post("/api/year-end/close", { endsOn: "2025-12-31" });
  expect(again.status).toBe(409);
  expect(((await again.json()) as { error: string }).error).toContain(
    "already closed",
  );

  const earlier = await post("/api/year-end/close", { endsOn: "2024-12-31" });
  expect(earlier.status).toBe(400);
  expect(((await earlier.json()) as { error: string }).error).toContain(
    "before the last one",
  );
  await unlock();
});

/**
 * The books balance afterwards.
 *
 * The one property that must survive every closing entry: the entry is
 * balanced, so the balance sheet still is.
 */
test("the closing entry balances", async () => {
  const entries = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  for (const entry of entries.filter((e) =>
    (e.source ?? "").startsWith("year-end"),
  )) {
    const lines = await db
      .select()
      .from(schema.journalLines)
      .where(eq(schema.journalLines.entryId, entry.id));
    const debits = lines.reduce((n, l) => n + l.debitCents, 0);
    const credits = lines.reduce((n, l) => n + l.creditCents, 0);
    expect(debits).toBe(credits);
    expect(debits).toBeGreaterThan(0);
  }
});

/**
 * A closed year is locked, or its accounts quietly refill.
 *
 * The closing entry emptied them; a month still open to posting fills them
 * again, and the balance sheet that was signed stops agreeing with the books.
 */
test("closing a year locks it", async () => {
  await movement("2027-02-01T00:00:00Z", 2_000, 500);
  const closed = await post("/api/year-end/close", { endsOn: "2027-12-31" });
  expect(closed.status).toBe(201);

  const [settings] = await db
    .select()
    .from(schema.ledgerSettings)
    .where(eq(schema.ledgerSettings.organizationId, orgId))
    .limit(1);
  expect(settings?.closedThrough?.toISOString().slice(0, 10)).toBe(
    "2027-12-31",
  );

  // And posting into it is refused by the lock that already existed.
  const refused = await post("/api/journal/entries", {
    memo: "Too late",
    postedAt: "2027-06-01T00:00:00Z",
    lines: [
      { accountId: fuel, debitCents: 100 },
      { accountId: cash, creditCents: 100 },
    ],
  });
  expect(refused.status).toBe(409);
});

/**
 * And reopening it, by reversal.
 *
 * An accountant coming back with a change is ordinary. Deleting the closing
 * entry would leave a balance sheet that had been printed and signed
 * disagreeing with the books it came from and nothing to explain it.
 */
test("a year can be reopened, and the reversal puts everything back", async () => {
  const retained = await retainedAccount();
  if (!retained) throw new Error("no retained earnings account");
  const before = await balanceOf(retained);

  const reopened = await post("/api/year-end/reopen", { endsOn: "2027-12-31" });
  expect(reopened.status).toBe(200);

  // The year's figures are back where they were.
  expect(await balanceOf(sales)).toBe(-2_000);
  expect(await balanceOf(fuel)).toBe(500);
  expect(await balanceOf(retained)).toBe(before + 1_500);

  /*
   * The lock comes off 2027, or the reversal could never have been posted and
   * a year could be closed once and never reopened — but only as far back as
   * the year before it. 2025 and 2026 were closed earlier in this suite and
   * were never reopened, so the books stay locked through the last day of
   * 2026: their accounts are already emptied into equity, and a posting into
   * either would refill them.
   */
  const [settings] = await db
    .select()
    .from(schema.ledgerSettings)
    .where(eq(schema.ledgerSettings.organizationId, orgId))
    .limit(1);
  expect(settings?.closedThrough?.toISOString().slice(0, 10)).toBe(
    "2026-12-31",
  );

  // The original close is still in the books beside its reversal.
  const closes = await db
    .select()
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, "year-end:2027-12-31"),
      ),
    );
  expect(closes).toHaveLength(1);
});

test("a reopened year can be closed again", async () => {
  const res = await post("/api/year-end/close", { endsOn: "2027-12-31" });
  expect(res.status).toBe(201);
  expect(((await res.json()) as { retainedCents: number }).retainedCents).toBe(
    1_500,
  );
  // And closed now: two closes and one reopening is a closed year. Read as
  // two sets, it was open, and closing it a third time doubled its profit.
  expect(
    (await post("/api/year-end/close", { endsOn: "2027-12-31" })).status,
  ).toBe(409);
  await unlock();
});

test("reopening a year that was never closed says so", async () => {
  const res = await post("/api/year-end/reopen", { endsOn: "2019-12-31" });
  expect(res.status).toBe(404);
});

test("a year with nothing in it is not closed", async () => {
  const res = await post("/api/year-end/close", { endsOn: "2028-12-31" });
  // An entry full of nothing is noise in the journal for ever.
  expect(res.status).toBe(400);
  await unlock();
});

test("a date that is not a date is refused", async () => {
  expect(
    (await post("/api/year-end/close", { endsOn: "last Tuesday" })).status,
  ).toBe(400);
});

test("closing and reopening are written into the log", async () => {
  const events = await db
    .select()
    .from(schema.securityEvents)
    .where(eq(schema.securityEvents.organizationId, orgId));
  const actions = events.map((e) => e.action);
  expect(actions).toContain("year.closed");
  expect(actions).toContain("year.reopened");
});

/**
 * Reopening one year must not reopen every year before it.
 *
 * The lock comes off so the reversal can be dated inside the year it undoes —
 * and it was left off. A business that had closed 2028 and then 2029, and
 * reopened 2029 because its accountant came back with a change, had 2028 open
 * to posting again with nothing on any screen saying so. Its closing entry had
 * already emptied that year's accounts into equity, so anything posted into it
 * refills them and the balance sheet that was signed stops agreeing with the
 * books. The one outcome the close was written to prevent, reached through
 * the door beside it.
 *
 * 2027 is already closed and reopened above, so this works in the two years
 * after it.
 */
test("reopening a year leaves the year before it closed", async () => {
  await movement("2028-03-01T00:00:00Z", 4_000, 1_000);
  expect(
    (await post("/api/year-end/close", { endsOn: "2028-12-31" })).status,
  ).toBe(201);

  await movement("2029-03-01T00:00:00Z", 6_000, 2_000);
  expect(
    (await post("/api/year-end/close", { endsOn: "2029-12-31" })).status,
  ).toBe(201);

  expect(
    (await post("/api/year-end/reopen", { endsOn: "2029-12-31" })).status,
  ).toBe(200);

  // 2028 is still closed, so the books are still locked through its last day.
  const [settings] = await db
    .select()
    .from(schema.ledgerSettings)
    .where(eq(schema.ledgerSettings.organizationId, orgId))
    .limit(1);
  expect(settings?.closedThrough?.toISOString().slice(0, 10)).toBe(
    "2028-12-31",
  );

  // Said as behaviour as well as as a row: posting into 2028 is refused.
  const refused = await post("/api/journal/entries", {
    memo: "Into a year that was closed",
    postedAt: "2028-06-01T00:00:00Z",
    lines: [
      { accountId: fuel, debitCents: 100 },
      { accountId: cash, creditCents: 100 },
    ],
  });
  expect(refused.status).toBe(409);

  // And 2029, the year just reopened, takes a posting again.
  const allowed = await post("/api/journal/entries", {
    memo: "Into the reopened year",
    postedAt: "2029-06-01T00:00:00Z",
    lines: [
      { accountId: fuel, debitCents: 100 },
      { accountId: cash, creditCents: 100 },
    ],
  });
  expect(allowed.status).toBe(201);

  await unlock();
});

/** What the books are locked through right now, as a plain day. */
async function lockedThrough(): Promise<string | null> {
  const [settings] = await db
    .select()
    .from(schema.ledgerSettings)
    .where(eq(schema.ledgerSettings.organizationId, orgId))
    .limit(1);
  return settings?.closedThrough?.toISOString().slice(0, 10) ?? null;
}

/**
 * A reopen that fails part-way must leave the year closed.
 *
 * Reopening is three steps: the lock comes off so the reversal can be dated
 * inside the year it undoes, the reversal posts, and the lock goes back on as
 * far as the year before. They used to be three commits, so anything that
 * threw after the first left a business's closed year open to posting —
 * silently, with nothing on any screen saying so, and the accounts of that
 * year already emptied into equity. A closed period is a control an auditor
 * asks about. It does not come off because a later step failed.
 *
 * The interruption is the reversal being refused: the closing entry it mirrors
 * is knocked out of balance first, and `postJournalEntry` will not write an
 * unbalanced entry. That is the real guard firing, not a stubbed throw.
 */
test("a reopen that fails part-way leaves the year closed", async () => {
  await movement("2030-03-01T00:00:00Z", 5_000, 2_000);
  expect(
    (await post("/api/year-end/close", { endsOn: "2030-12-31" })).status,
  ).toBe(201);
  expect(await lockedThrough()).toBe("2030-12-31");

  const [closing] = await db
    .select()
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, "year-end:2030-12-31"),
      ),
    )
    .limit(1);
  if (!closing) throw new Error("the close posted no entry");

  const [line] = await db
    .select()
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, closing.id))
    .limit(1);
  if (!line) throw new Error("the closing entry has no lines");
  await db
    .update(schema.journalLines)
    .set({ debitCents: line.debitCents + 1, creditCents: line.creditCents })
    .where(eq(schema.journalLines.id, line.id));

  const res = await post("/api/year-end/reopen", { endsOn: "2030-12-31" });
  expect(res.status).not.toBe(200);

  // The lock is exactly where the close left it. This is the assertion that
  // fails the moment the unlock is committed on its own again.
  expect(await lockedThrough()).toBe("2030-12-31");

  // And no half-made reversal is sitting in the books.
  const reversals = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, "year-end-reopened:2030-12-31"),
      ),
    );
  expect(reversals).toHaveLength(0);

  // Put the closing entry back and the lock down, for whatever runs next.
  await db
    .update(schema.journalLines)
    .set({ debitCents: line.debitCents })
    .where(eq(schema.journalLines.id, line.id));
  await unlock();
});

/**
 * Ten presses of Close, and then ten of Reopen, all at once.
 *
 * "Already closed" was a read in front of the posting, so every press closed
 * the year and equity held its profit ten times over.
 */
test("ten closes at once close the year once, and ten reopens reopen it once", async () => {
  await movement("2031-03-01T00:00:00Z", 7_000, 1_000);
  const sources = async (source: string) =>
    (
      await db
        .select({ id: schema.journalEntries.id })
        .from(schema.journalEntries)
        .where(
          and(
            eq(schema.journalEntries.organizationId, orgId),
            eq(schema.journalEntries.source, source),
          ),
        )
    ).length;

  const closes = await Promise.all(
    Array.from({ length: 10 }, () =>
      post("/api/year-end/close", { endsOn: "2031-12-31" }),
    ),
  );
  expect(closes.filter((r) => r.status === 201)).toHaveLength(1);
  expect(await sources("year-end:2031-12-31")).toBe(1);

  const reopens = await Promise.all(
    Array.from({ length: 10 }, () =>
      post("/api/year-end/reopen", { endsOn: "2031-12-31" }),
    ),
  );
  expect(reopens.filter((r) => r.status === 200)).toHaveLength(1);
  expect(await sources("year-end-reopened:2031-12-31")).toBe(1);

  await unlock();
}, 30_000);

/**
 * The second reopen of a year undoes the second close, not the first again.
 *
 * Both closes are sourced `year-end:<day>` and nothing orders them, so the
 * reopen took whichever came back first. With different figures in each
 * close, reversing the first twice leaves equity out by the difference.
 */
test("close, reopen, close, reopen reverses the close that stands", async () => {
  const retained = await retainedAccount();
  if (!retained) throw new Error("no retained earnings account");
  const before = await balanceOf(retained);

  await movement("2032-03-01T00:00:00Z", 3_000, 1_000);
  expect(
    (await post("/api/year-end/close", { endsOn: "2032-12-31" })).status,
  ).toBe(201);
  expect(
    (await post("/api/year-end/reopen", { endsOn: "2032-12-31" })).status,
  ).toBe(200);
  await unlock();

  // A late sale, so the second close has different figures from the first.
  await movement("2032-06-01T00:00:00Z", 4_000, 0);
  expect(
    (await post("/api/year-end/close", { endsOn: "2032-12-31" })).status,
  ).toBe(201);
  expect(
    (await post("/api/year-end/reopen", { endsOn: "2032-12-31" })).status,
  ).toBe(200);

  // Both closes undone, so equity holds nothing of 2032.
  expect(await balanceOf(retained)).toBe(before);
  await unlock();
});

/**
 * A reopen does not lift a lock somebody set after the close.
 *
 * Closed through 2034, then locked through March 2035 when the first
 * quarter's return was filed. Reopening 2034 took the lock off, posted the
 * reversal, and put it back only as far as the last year still closed — the
 * one before 2034, or nothing — so a filed quarter was open to posting with
 * nothing on any screen saying so. The lock it threw away was a decision
 * somebody made through the ledger's own setting, and it is lifted the same
 * way or not at all.
 */
test("reopening a year refuses while a later lock stands", async () => {
  await movement("2034-03-01T00:00:00Z", 5_000, 1_000);
  expect(
    (await post("/api/year-end/close", { endsOn: "2034-12-31" })).status,
  ).toBe(201);
  await db
    .update(schema.ledgerSettings)
    .set({ closedThrough: new Date("2035-03-31T00:00:00Z") })
    .where(eq(schema.ledgerSettings.organizationId, orgId));

  const refused = await post("/api/year-end/reopen", { endsOn: "2034-12-31" });
  expect(refused.status).toBe(409);
  expect(await lockedThrough()).toBe("2035-03-31");
  const reversals = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, "year-end-reopened:2034-12-31"),
      ),
    );
  expect(reversals).toHaveLength(0);

  // Brought back to the year end deliberately, the reopen goes ahead.
  await db
    .update(schema.ledgerSettings)
    .set({ closedThrough: new Date("2034-12-31T00:00:00Z") })
    .where(eq(schema.ledgerSettings.organizationId, orgId));
  expect(
    (await post("/api/year-end/reopen", { endsOn: "2034-12-31" })).status,
  ).toBe(200);
  await unlock();
});

/**
 * Reopening a year puts back the lock that stood before it was closed.
 *
 * Locked through September when the third quarter was filed, then closed at
 * the year end. The close moved the lock to 31 December and the September
 * date was kept nowhere, so the reopen put the lock back to the last year
 * still closed, or to nothing, and three filed quarters were open to posting.
 */
test("reopening a year restores the lock that stood before the close", async () => {
  await movement("2036-03-01T00:00:00Z", 4_000, 500);
  await db
    .update(schema.ledgerSettings)
    .set({ closedThrough: new Date("2036-09-30T00:00:00Z") })
    .where(eq(schema.ledgerSettings.organizationId, orgId));

  expect(
    (await post("/api/year-end/close", { endsOn: "2036-12-31" })).status,
  ).toBe(201);
  expect(await lockedThrough()).toBe("2036-12-31");

  expect(
    (await post("/api/year-end/reopen", { endsOn: "2036-12-31" })).status,
  ).toBe(200);
  expect(await lockedThrough()).toBe("2036-09-30");
  await unlock();
});

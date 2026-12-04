import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { CORE_ACCOUNTS, ensureAccount } from "@sentrello/db/ledger";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import { categorise, ruleMatches } from "./bank-rules";
import proAccounting from "./index";

/**
 * The only thing on the platform that writes to the ledger unattended.
 *
 * A rule turns "this statement line says Acme Fuel" into a posted journal
 * entry with nobody watching, which is what makes it the feature a bookkeeper
 * actually wants and the one most able to do damage quietly. Everything below
 * is a boundary on that: what it may look at, which way round it posts, and
 * how somebody gets out of it when the rule was wrong.
 */
const suffix = crypto.randomUUID().slice(0, 8);
/**
 * The real Free half beside the bundle, the way an instance runs them.
 *
 * The bundle's routes lean on the chart the Free half owns — `/api/accounts`
 * is where a test gets an account to post against — so both register on one
 * app, exactly as the host loads them. `money` is imported by path from the
 * sibling checkout rather than statically: a static import across the
 * repository boundary pulls Core into this build's project references, and
 * `tsc -b` starts writing build output into Core's source tree.
 */
const app = createModuleApp();

async function registerBothHalves() {
  registerForTest(proAccounting, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  registerForTest(money, app);
}

let headers: Headers;
let orgId: string;
let bank = "";
let fuel = "";
let sales = "";
let importId = "";

type BankRuleRow = typeof schema.bankRules.$inferSelect;

/**
 * The second business, remembered rather than tidied where it is made.
 *
 * An organization left behind is not an untidy row: the sign-in log resolves
 * an attempt against an unknown address to the oldest organization there is,
 * so a leftover from here becomes the one another module's tests write their
 * events against and then cannot find.
 */
let otherOrgId: string | null = null;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

async function account(code: string, name: string, type: string) {
  const res = await post("/api/accounts", { code, name, type });
  const { account: made } = (await res.json()) as { account: { id: string } };
  return made.id;
}

/** A statement line, straight into the table the importer writes. */
async function line(
  description: string,
  amountCents: number,
  extra: Partial<typeof schema.bankTransactions.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.bankTransactions)
    .values({
      organizationId: orgId,
      importId,
      date: new Date("2026-08-15T00:00:00Z"),
      description,
      amountCents,
      bankAccountId: bank,
      ...extra,
    })
    .returning();
  if (!row) throw new Error("the statement line was not written");
  return row;
}

async function rule(body: Record<string, unknown>) {
  const res = await post("/api/bank-rules", {
    name: "Fuel",
    matchText: "acme fuel",
    accountId: fuel,
    ...body,
  });
  const { rule: made } = (await res.json()) as { rule: { id: string } };
  return made;
}

/** What a line ended up posted against, or nothing. */
async function postedAgainst(id: string) {
  const [row] = await db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, id))
    .limit(1);
  if (!row?.matchedEntryId) return null;
  const lines = await db
    .select()
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, row.matchedEntryId));
  const [entry] = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.id, row.matchedEntryId))
    .limit(1);
  return { entry, lines };
}

beforeAll(async () => {
  await registerBothHalves();

  const signUp = await signUpAsOwner({
    email: `rules-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Rules ${suffix}`, slug: `rules-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  bank = await account("1000", "Current account", "asset");
  await db
    .update(schema.accounts)
    .set({ isBank: true })
    .where(eq(schema.accounts.id, bank));
  fuel = await account("6100", "Fuel", "expense");
  sales = await account("4000", "Sales", "income");

  const [batch] = await db
    .insert(schema.bankImports)
    .values({ organizationId: orgId, filename: "statement.csv" })
    .returning();
  if (!batch) throw new Error("the statement was not created");
  importId = batch.id;
});

afterAll(async () => {
  await scrub(orgId);
  if (otherOrgId) await scrub(otherOrgId);
});

async function scrub(id: string) {
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, id));
  for (const entry of entries) {
    await db
      .delete(schema.journalLines)
      .where(eq(schema.journalLines.entryId, entry.id));
  }
  for (const t of [
    schema.bankTransactions,
    schema.bankImports,
    schema.bankRules,
    schema.journalEntries,
    schema.accounts,
    schema.securityEvents,
    schema.ledgerSettings,
  ]) {
    await db.delete(t).where(eq(t.organizationId, id));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, id));
  await db.delete(schema.organizations).where(eq(schema.organizations.id, id));
}

/**
 * Money out is an expense leaving the bank, and money in is not.
 *
 * The direction decides which side of the entry each account is on, and
 * getting it backwards produces an entry that balances perfectly and says the
 * opposite of what happened — the class of error nothing downstream can catch,
 * because the books add up.
 */
test("money out debits the account and credits the bank", async () => {
  const row = await line("ACME FUEL #4471", -4_250);
  await rule({});
  const run = await post("/api/bank-rules/apply", {});
  expect(run.status).toBe(200);
  expect(((await run.json()) as { applied: number }).applied).toBe(1);

  const posted = await postedAgainst(row.id);
  const byAccount = new Map(posted?.lines.map((l) => [l.accountId, l]));
  expect(byAccount.get(fuel)?.debitCents).toBe(4_250);
  expect(byAccount.get(bank)?.creditCents).toBe(4_250);
  expect(byAccount.get(fuel)?.creditCents).toBe(0);

  // And it says which rule did it, which is what makes a wrong one findable.
  expect(posted?.entry?.source).toStartWith("bank-rule:");

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

test("money in debits the bank and credits the account", async () => {
  // A customer paying by transfer. Not a processor's payout, which is the
  // card money already counted as sales, and clears Payments in Transit.
  const row = await line("HARBOUR LTD PAYMENT", 12_000);
  await rule({ name: "Harbour", matchText: "harbour", accountId: sales });
  await post("/api/bank-rules/apply", {});

  const posted = await postedAgainst(row.id);
  const byAccount = new Map(posted?.lines.map((l) => [l.accountId, l]));
  expect(byAccount.get(bank)?.debitCents).toBe(12_000);
  expect(byAccount.get(sales)?.creditCents).toBe(12_000);

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

/**
 * The two lines a rule must never touch.
 *
 * A reconciled line is somebody's own work and posting over it would double
 * the money. A pending line is a figure the bank has not committed to, and the
 * amount can still change under an entry already posted against it.
 */
test("a reconciled line and a pending line are both left alone", async () => {
  const reconciled = await line("ACME FUEL settled", -1_000, {
    matchedEntryId: crypto.randomUUID(),
  });
  const pending = await line("ACME FUEL pending", -2_000, { pending: true });
  await rule({});

  const run = await post("/api/bank-rules/apply", {});
  expect(((await run.json()) as { applied: number }).applied).toBe(0);

  const [stillPending] = await db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, pending.id))
    .limit(1);
  expect(stillPending?.matchedEntryId).toBeNull();

  const [untouched] = await db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, reconciled.id))
    .limit(1);
  // Exactly as it was: not repointed at a new entry of the rule's own.
  expect(untouched?.matchedEntryId).toBe(reconciled.matchedEntryId);

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

/**
 * The bounds are on the size, not on the number.
 *
 * Money out is negative here, so a rule reading "up to fifty dollars" written
 * against the raw figure means "anything below minus fifty dollars" — and
 * matches every large payment it was written to exclude while ignoring the
 * small ones it was written for.
 */
test("an amount limit means the size of the payment", async () => {
  const small = await line("ACME FUEL small", -1_000);
  const large = await line("ACME FUEL large", -90_000);
  await rule({ maxCents: 5_000 });

  await post("/api/bank-rules/apply", {});
  expect(await postedAgainst(small.id)).not.toBeNull();
  expect(await postedAgainst(large.id)).toBeNull();

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

test("a rule set to money in ignores money going out", async () => {
  const out = await line("TRANSFER acme savings", -30_000);
  await rule({
    name: "From savings",
    matchText: "acme savings",
    direction: "in",
  });

  await post("/api/bank-rules/apply", {});
  expect(await postedAgainst(out.id)).toBeNull();

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

/**
 * The first rule that matches, in the order the business set.
 *
 * Two rules that both fit is not an error to refuse; it is a business saying
 * which it prefers. Without an order the winner is whatever the database
 * returned first, which changes.
 */
test("the lower priority rule wins when two match", async () => {
  const row = await line("ACME FUEL priority", -5_500);
  await rule({ name: "Late", accountId: sales, priority: 200 });
  await rule({ name: "Early", accountId: fuel, priority: 10 });

  await post("/api/bank-rules/apply", {});
  const posted = await postedAgainst(row.id);
  expect(posted?.lines.some((l) => l.accountId === fuel)).toBe(true);
  expect(posted?.lines.some((l) => l.accountId === sales)).toBe(false);

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

test("a disabled rule does nothing", async () => {
  const row = await line("ACME FUEL disabled", -700);
  await rule({ enabled: false });
  await post("/api/bank-rules/apply", {});
  expect(await postedAgainst(row.id)).toBeNull();

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

/**
 * The control that makes writing one safe.
 *
 * Somebody who is not sure what they are doing types a rule matching on "a"
 * and would otherwise find out by way of a hundred journal entries. The
 * preview answers from the rule as typed, before it is saved, and has to agree
 * with what the rule then does — a preview that lies is worse than none.
 */
test("a preview says what the rule would take, and agrees with what it takes", async () => {
  const one = await line("ACME FUEL preview a", -1_100);
  await line("ACME FUEL preview b", -1_200, { pending: true });
  await line("ACME FUEL preview c", -1_400, {
    matchedEntryId: crypto.randomUUID(),
  });
  await line("SOMETHING ELSE", -1_300);

  const res = await post("/api/bank-rules/preview", {
    name: "Fuel",
    matchText: "acme fuel preview",
    accountId: fuel,
  });
  expect(res.status).toBe(200);
  const preview = (await res.json()) as {
    matched: number;
    wouldPost: number;
    examples: unknown[];
  };
  // Three lines say the words. One is pending and one is already reconciled,
  // so only one of them is a line a rule may post — which is the difference
  // between "this rule does nothing" and "this rule is too late".
  expect(preview.matched).toBe(3);
  expect(preview.wouldPost).toBe(1);
  expect(preview.examples).toHaveLength(3);

  await rule({ matchText: "acme fuel preview" });
  const run = await post("/api/bank-rules/apply", {});
  expect(((await run.json()) as { applied: number }).applied).toBe(
    preview.wouldPost,
  );
  expect(await postedAgainst(one.id)).not.toBeNull();

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

/**
 * Directly, because nothing can reach it through a route.
 *
 * `readRule` refuses an empty rule at the door, so the guard inside the
 * matcher is never met by anything a person can send — and an assertion that
 * cannot fail is worth nothing. `ruleMatches` is exported and is what the
 * preview, the applier and anything written later all ask, so it is tested as
 * the function it is.
 */
test("a rule with no words in it claims nothing, asked directly", () => {
  const row = {
    ...({} as unknown as typeof schema.bankTransactions.$inferSelect),
    description: "ANYTHING AT ALL",
    amountCents: -100,
    matchedEntryId: null,
    pending: false,
  };
  const empty = {
    ...({} as unknown as typeof schema.bankRules.$inferSelect),
    enabled: true,
    matchType: "contains",
    matchText: "   ",
    direction: "any",
    minCents: null,
    maxCents: null,
  };
  expect(ruleMatches(empty, row)).toBe(false);
  // And the same rule with words in it does claim it, so the false above is
  // the empty text rather than the stub.
  expect(ruleMatches({ ...empty, matchText: "anything" }, row)).toBe(true);
});

/**
 * Off, rather than gone.
 *
 * A supplier changes or a subscription pauses, and the rule is wrong for a
 * month. Deleting it loses the count of what it has already done — the only
 * record of how much of the bookkeeping it was doing — so the screen turns it
 * off, and this is the route behind that.
 */
test("a rule can be turned off and back on without losing its history", async () => {
  const made = await rule({ name: "Pausable" });
  const row = await line("ACME FUEL paused", -2_500);

  const off = await req(`/api/bank-rules/${made.id}`, {
    method: "PUT",
    body: JSON.stringify({
      name: "Pausable",
      matchText: "acme fuel",
      accountId: fuel,
      enabled: false,
    }),
  });
  expect(off.status).toBe(200);
  expect(((await off.json()) as { rule: BankRuleRow }).rule.enabled).toBe(
    false,
  );

  await post("/api/bank-rules/apply", {});
  expect(await postedAgainst(row.id)).toBeNull();

  const on = await req(`/api/bank-rules/${made.id}`, {
    method: "PUT",
    body: JSON.stringify({
      name: "Pausable",
      matchText: "acme fuel",
      accountId: fuel,
      enabled: true,
    }),
  });
  expect(on.status).toBe(200);

  await post("/api/bank-rules/apply", {});
  expect(await postedAgainst(row.id)).not.toBeNull();

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

/**
 * A real rule, in a real second business.
 *
 * An id that exists nowhere answers 404 whether the route is scoped or not, so
 * that version of this test held nothing — the same trap the journal's
 * reversal test fell into. This one makes a rule as another business and asks
 * the first to change and delete it, which is what a leak would look like.
 */
test("another business's rule cannot be changed or deleted", async () => {
  const other = await auth.api.createOrganization({
    body: { name: `Other ${suffix}`, slug: `other-rules-${suffix}` },
    headers,
  });
  if (!other) throw new Error("could not create the second organization");
  otherOrgId = other.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: other.id },
    headers,
  });

  const theirAccount = await account("6100", "Fuel", "expense");
  const theirs = await rule({ name: "Theirs", accountId: theirAccount });

  /**
   * And a line of theirs for a rule of ours to reach for.
   *
   * `applyRules` sweeps unreconciled statement lines. Without the organization
   * on that query it sweeps everybody's, and a rule written by one business
   * posts another business's fuel into its own expense account — a leak that
   * writes to two sets of books at once.
   */
  const [theirLine] = await db
    .insert(schema.bankTransactions)
    .values({
      organizationId: other.id,
      importId,
      date: new Date("2026-08-16T00:00:00Z"),
      description: "ACME FUEL theirs",
      amountCents: -6_600,
      bankAccountId: theirAccount,
    })
    .returning();
  if (!theirLine) throw new Error("their statement line was not written");

  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const strangers = theirs.id;
  const changed = await req(`/api/bank-rules/${strangers}`, {
    method: "PUT",
    body: JSON.stringify({
      name: "Theirs",
      matchText: "anything",
      accountId: fuel,
    }),
  });
  expect(changed.status).toBe(404);

  const deleted = await req(`/api/bank-rules/${strangers}`, {
    method: "DELETE",
  });
  expect(deleted.status).toBe(404);

  // And it is still theirs, unchanged.
  const [after] = await db
    .select()
    .from(schema.bankRules)
    .where(eq(schema.bankRules.id, strangers))
    .limit(1);
  expect(after?.name).toBe("Theirs");

  // Nor does our own rule reach across and post their statement line.
  await rule({ name: "Ours", matchText: "acme fuel theirs" });
  await post("/api/bank-rules/apply", {});
  const [theirsAfter] = await db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, theirLine.id))
    .limit(1);
  expect(theirsAfter?.matchedEntryId).toBeNull();

  /**
   * And our own books gained nothing from it.
   *
   * Their row staying unreconciled is not the whole answer: the write that
   * marks a line is scoped even when the sweep is not, so an unscoped sweep
   * shows up as an entry posted into *our* ledger against *their* account and
   * their statement line left looking untouched. That is the leak, and it is
   * on our side of it.
   */
  const ours = await db
    .select({ accountId: schema.journalLines.accountId })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));
  expect(ours.some((l) => l.accountId === theirAccount)).toBe(false);

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
});

test("a rule with nothing to match on is refused", async () => {
  const res = await post("/api/bank-rules", {
    name: "Everything",
    matchText: "   ",
    accountId: fuel,
  });
  // It would claim every line on the statement.
  expect(res.status).toBe(400);
});

test("a rule cannot post into another business's account", async () => {
  const res = await post("/api/bank-rules", {
    name: "Theirs",
    matchText: "anything",
    accountId: crypto.randomUUID(),
  });
  expect(res.status).toBe(400);
  // Named, so it cannot pass on some other complaint about the body.
  expect(((await res.json()) as { error: string }).error).toContain(
    "not an account of yours",
  );
});

test("a rule whose smallest amount is above its largest is refused", async () => {
  const res = await post("/api/bank-rules", {
    name: "Impossible",
    matchText: "anything",
    accountId: fuel,
    minCents: 10_000,
    maxCents: 100,
  });
  // It silently matches nothing otherwise, which reads as a broken product.
  expect(res.status).toBe(400);
});

/**
 * Getting out of it.
 *
 * A rule applied to two hundred lines is two hundred entries, and the person
 * who has to undo that is the reason this route exists. It reverses rather
 * than deletes, so the mistake and the correction are both in the books.
 */
test("undoing a categorisation reverses it and frees the line", async () => {
  const row = await line("ACME FUEL undo", -3_300);
  const done = await post(`/api/bank-transactions/${row.id}/categorise`, {
    accountId: fuel,
  });
  expect(done.status).toBe(201);
  const first = await postedAgainst(row.id);
  expect(first).not.toBeNull();

  const undone = await post(
    `/api/bank-transactions/${row.id}/uncategorise`,
    {},
  );
  expect(undone.status).toBe(200);

  const [after] = await db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, row.id))
    .limit(1);
  expect(after?.matchedEntryId).toBeNull();

  // The original is still there, with its mirror beside it.
  const reversal = await db
    .select()
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `reversal:${first?.entry?.id}`),
      ),
    );
  expect(reversal).toHaveLength(1);
});

/**
 * Undone once, however often it is pressed.
 *
 * The entry was read, its mirror posted, and the line let go after, with
 * nothing claimed in between: five presses at once each found the line still
 * categorised and each posted a reversal, so the fuel came back off the books
 * five times for one line.
 */
test("an undo pressed five times at once reverses once", async () => {
  const row = await line("ACME FUEL undo five", -2_100);
  await post(`/api/bank-transactions/${row.id}/categorise`, {
    accountId: fuel,
  });
  const first = await postedAgainst(row.id);
  const answers = await Promise.all(
    Array.from({ length: 5 }, () =>
      post(`/api/bank-transactions/${row.id}/uncategorise`, {}),
    ),
  );
  expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
  expect(await entriesFrom(`reversal:${first?.entry?.id}`)).toHaveLength(1);
}, 30_000);

/**
 * And not out of somebody else's work.
 *
 * A line reconciled against an invoice carries a payment and a document.
 * Reversing that from a statement screen would leave the invoice saying it was
 * paid and the books saying it was not.
 */
test("a line reconciled against an invoice is not undone from here", async () => {
  const row = await line("PAYMENT FOR INVOICE", 5_000);
  const { entry } = await postSomethingElse(row.id);

  const res = await post(`/api/bank-transactions/${row.id}/uncategorise`, {});
  expect(res.status).toBe(409);

  const [after] = await db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, row.id))
    .limit(1);
  expect(after?.matchedEntryId).toBe(entry);
});

/** An entry that did not come from a rule or a categorisation. */
async function postSomethingElse(rowId: string) {
  const [entry] = await db
    .insert(schema.journalEntries)
    .values({
      organizationId: orgId,
      memo: "Invoice INV-1 paid",
      source: "invoice:INV-1",
      postedAt: new Date(),
    })
    .returning();
  if (!entry) throw new Error("the entry was not written");
  await db
    .update(schema.bankTransactions)
    .set({ matchedEntryId: entry.id })
    .where(eq(schema.bankTransactions.id, rowId));
  return { entry: entry.id };
}

test("categorising against the bank account itself is refused", async () => {
  const row = await line("ACME FUEL self", -900);
  const res = await post(`/api/bank-transactions/${row.id}/categorise`, {
    accountId: bank,
  });
  // It balances perfectly and says nothing, so nothing downstream would ever
  // question it.
  expect(res.status).toBe(400);
});

test("a line already reconciled cannot be categorised again", async () => {
  const row = await line("ACME FUEL twice", -1_500);
  expect(
    (
      await post(`/api/bank-transactions/${row.id}/categorise`, {
        accountId: fuel,
      })
    ).status,
  ).toBe(201);
  const again = await post(`/api/bank-transactions/${row.id}/categorise`, {
    accountId: fuel,
  });
  expect(again.status).toBe(409);
});

/** Entries posted from one source, however many there are. */
const entriesFrom = (source: string) =>
  db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, source),
      ),
    );

test("ten categorisations of one line at once post it once", async () => {
  const row = await line("ACME FUEL race", -1_700);
  const answers = await Promise.all(
    Array.from({ length: 10 }, () =>
      post(`/api/bank-transactions/${row.id}/categorise`, { accountId: fuel }),
    ),
  );
  expect(answers.map((r) => r.status).sort()).toEqual([
    201,
    ...Array(9).fill(409),
  ]);
  expect(await entriesFrom(`bank-category:${row.id}`)).toHaveLength(1);
}, 30_000);

test("rules applied five times at once post a line once", async () => {
  const made = await rule({ name: "Race", matchText: `rule race ${suffix}` });
  const row = await line(`RULE RACE ${suffix}`, -2_100);
  const runs = await Promise.all(
    Array.from({ length: 5 }, () => post("/api/bank-rules/apply", {})),
  );
  expect(runs.every((r) => r.status === 200)).toBe(true);
  expect(await entriesFrom(`bank-rule:${made.id}`)).toHaveLength(1);
  expect((await postedAgainst(row.id))?.entry?.source).toBe(
    `bank-rule:${made.id}`,
  );
}, 30_000);

/**
 * Each rule counts its own lines.
 *
 * The counter was `rule.timesApplied + applied + 1`, where `applied` is the
 * run's total across every rule — so a run that fed two rules credited the
 * second with the first's lines as well, and a third with both. It is the
 * figure a business reads to decide whether a rule still earns its place, and
 * it grew faster the more rules there were.
 */
test("one run, two rules, and each counts what it actually took", async () => {
  const account = await ensureAccount(orgId, CORE_ACCOUNTS.generalExpense);
  const [batch] = await db
    .insert(schema.bankImports)
    .values({ organizationId: orgId, filename: "two-rules.csv" })
    .returning();
  if (!batch) throw new Error("could not create the statement");

  await db.insert(schema.bankTransactions).values([
    {
      organizationId: orgId,
      importId: batch.id,
      date: new Date(),
      description: "ALPHA FUEL",
      amountCents: -1_000,
    },
    {
      organizationId: orgId,
      importId: batch.id,
      date: new Date(),
      description: "ALPHA FUEL",
      amountCents: -2_000,
    },
    {
      organizationId: orgId,
      importId: batch.id,
      date: new Date(),
      description: "BETA POWER",
      amountCents: -3_000,
    },
  ]);

  const made: string[] = [];
  for (const text of ["ALPHA FUEL", "BETA POWER"]) {
    const res = await post("/api/bank-rules", {
      name: text,
      matchText: text,
      matchType: "contains",
      accountId: account,
    });
    const { rule } = (await res.json()) as { rule: { id: string } };
    made.push(rule.id);
  }

  await post("/api/bank-rules/apply", {});

  const counts = new Map(
    (
      await db
        .select()
        .from(schema.bankRules)
        .where(eq(schema.bankRules.organizationId, orgId))
    ).map((rule) => [rule.id, rule.timesApplied]),
  );
  // Two lines and one line, not two and three.
  expect(counts.get(made[0] ?? "")).toBe(2);
  expect(counts.get(made[1] ?? "")).toBe(1);
});

/**
 * What the preview works out reaches the person deciding.
 *
 * The route has answered with the first ten matching lines since it was
 * written, and the screen drew the count alone: "12 lines on your statements
 * say this". Twelve is agreement whichever twelve they are, and this rule
 * posts to the ledger with nobody watching — so the one check that matters,
 * *are these the right lines*, was the one the screen made impossible.
 *
 * Also `lastAppliedAt`. "Used 40 times" says a rule worked; it does not say
 * the bank changed the wording in March and it has matched nothing since.
 */
test("the rule screen draws the lines and the date, not only the counts", async () => {
  const screen = await Bun.file(
    join(import.meta.dir, "../ui/src/accounting.tsx"),
  ).text();

  const rules = screen.slice(screen.indexOf("bank-rule-preview"));
  expect(rules).toContain("examples.map");
  expect(rules).toContain("lastAppliedAt");
});

test("a priority or a switch of the wrong kind is refused, not made 100 or on", async () => {
  // `{}` for a priority used to quietly become 100, and "no" for enabled
  // became on: both answered 201.
  for (const wrong of [
    { priority: {} },
    { priority: ["5"] },
    { enabled: "no" },
  ]) {
    const res = await post("/api/bank-rules", {
      name: "Wrong kind",
      matchText: "wrong kind",
      accountId: fuel,
      ...wrong,
    });
    expect(res.status, JSON.stringify(wrong)).toBe(400);
  }
});

/**
 * A line the bank restated after it was read is not posted at the old figure.
 *
 * The claim asked only whether the line was still unmatched, so a sync that
 * rewrote the amount between the read and the claim left an entry for the
 * first figure on a line showing the second. The claim now asks for the
 * figure the caller posted, and the entry rolls back with it.
 */
test("a line restated by the bank after it was read is not posted", async () => {
  const seen = await line("ACME FUEL restated", -1_800);
  await db
    .update(schema.bankTransactions)
    .set({ amountCents: -2_400 })
    .where(eq(schema.bankTransactions.id, seen.id));

  const source = `bank-category:${seen.id}`;
  expect(await categorise(orgId, seen, fuel, bank, source, "Fuel")).toBeNull();
  expect(await entriesFrom(source)).toHaveLength(0);

  // Gone back to provisional is refused the same way.
  await db
    .update(schema.bankTransactions)
    .set({ amountCents: -1_800, pending: true })
    .where(eq(schema.bankTransactions.id, seen.id));
  expect(await categorise(orgId, seen, fuel, bank, source, "Fuel")).toBeNull();
  expect(await entriesFrom(source)).toHaveLength(0);
});

/**
 * A rule into an account archived since it was written posts nothing.
 *
 * The ledger takes any account it is handed, so the rule went on filling an
 * account the chart had hidden, and the run counted it as applied. Held now,
 * by the account's name, in the run's answer — the one place the person who
 * pressed Run sees. Renaming the rule still saves (it keeps the account it
 * already names); a new rule into it, or a line categorised into it by hand,
 * is refused by name.
 */
test("a bank rule into an archived account does not post, and says why", async () => {
  const card = await account("6195", "Old fuel card", "expense");
  const made = await rule({
    name: "Old card",
    matchText: "zz-oldcard",
    accountId: card,
  });
  const row = await line("ZZ-OLDCARD 0042", -1_800);
  await db
    .update(schema.accounts)
    .set({ archivedAt: new Date() })
    .where(eq(schema.accounts.id, card));

  const run = await post("/api/bank-rules/apply", {});
  expect(run.status).toBe(200);
  const result = (await run.json()) as {
    applied: number;
    held: { ruleId: string; name: string; reason: string }[];
  };
  expect(result.applied).toBe(0);
  const held = result.held.find((h) => h.ruleId === made.id);
  expect(held?.name).toBe("Old card");
  expect(held?.reason).toContain("Old fuel card");
  expect(await postedAgainst(row.id)).toBeNull();

  const renamed = await req(`/api/bank-rules/${made.id}`, {
    method: "PUT",
    body: JSON.stringify({
      name: "Old card, retired",
      matchText: "zz-oldcard",
      accountId: card,
    }),
  });
  expect(renamed.status).toBe(200);

  const fresh = await post("/api/bank-rules", {
    name: "Another",
    matchText: "zz-oldcard",
    accountId: card,
  });
  expect(fresh.status).toBe(400);
  expect(((await fresh.json()) as { error: string }).error).toContain(
    "Old fuel card",
  );

  const byHand = await post(`/api/bank-transactions/${row.id}/categorise`, {
    accountId: card,
  });
  expect(byHand.status).toBe(400);
  expect(((await byHand.json()) as { error: string }).error).toContain(
    "Old fuel card",
  );
  expect(await postedAgainst(row.id)).toBeNull();

  await db
    .delete(schema.bankRules)
    .where(eq(schema.bankRules.organizationId, orgId));
  await db
    .delete(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, row.id));
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, schema } from "@sentrello/db";
import { caTaxAccountCode } from "@sentrello/db/ca-tax";
import { postJournalEntry } from "@sentrello/db/ledger";
import type { SentrelloEnv } from "@sentrello/module-sdk";
import { eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { caReturnNotes } from "./ca-returns";
import ledgerModule from "./index";

/**
 * The Canadian returns route: the same figures the computation proves,
 * served where the filing screen reads them, with the words a person needs
 * beside numbers they are about to attest to. The arithmetic itself is
 * proven in `@sentrello/db` and in the invoicing flow; what this pins down
 * is the wiring — the route answers, scoped to the session's organization,
 * and the notes match the returns actually present.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `ca-returns-${suffix}@example.test`;
const app = new Hono<SentrelloEnv>();

let orgId: string;
let headers: Headers;

beforeAll(async () => {
  ledgerModule.register({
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
    body: { name: `CA Returns ${suffix}`, slug: `ca-returns-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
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
  for (const [table, column] of [
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.taxDefinitions, schema.taxDefinitions.organizationId],
    [schema.accounts, schema.accounts.organizationId],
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

test("a business with no Canadian taxes gets no Canadian returns, and no lecture", async () => {
  const res = await app.request("http://localhost/api/accounting/ca-returns", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    gstHst: unknown;
    qst: unknown;
    pst: unknown[];
    notes: string[];
  };
  expect(body.gstHst).toBeNull();
  expect(body.qst).toBeNull();
  expect(body.pst).toHaveLength(0);
  // No GST/HST notes for a business that has no GST/HST to file.
  expect(body.notes.join(" ")).not.toContain("line 109");
});

test("the returns the definitions call for appear, dated notes beside them", async () => {
  // A Manitoba business: GST federally, RST to the province — defined the
  // way an import or a preset would write them, straight to the table.
  const [gst] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: "GST 5%",
      rateBp: 500,
      ratePpm: 50_000,
      regime: "ca",
      jurisdiction: "CA",
    })
    .returning();
  const [rst] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: "RST 7%",
      rateBp: 700,
      ratePpm: 70_000,
      regime: "ca",
      jurisdiction: "CA-MB",
      recoverable: false,
    })
    .returning();
  if (!gst || !rst) throw new Error("could not create tax definitions");

  // A sale posted the way the invoicing flow posts one — an instance with
  // no invoicing module still reaches these figures by journal.
  const account = async (code: string, name: string, type: string) => {
    const [row] = await db
      .insert(schema.accounts)
      .values({ organizationId: orgId, code, name, type })
      .returning();
    if (!row) throw new Error(`could not create account ${code}`);
    return row.id;
  };
  const ar = await account("1100", "Accounts Receivable", "asset");
  const income = await account("4000", "Sales", "income");
  const gstAccount = await account(
    caTaxAccountCode(gst.id),
    "Tax Payable — GST 5%",
    "liability",
  );
  const rstAccount = await account(
    caTaxAccountCode(rst.id),
    "Tax Payable — RST 7%",
    "liability",
  );
  await postJournalEntry(orgId, "Sale", `manual:${suffix}`, [
    { accountId: ar, debitCents: 112_000 },
    { accountId: income, creditCents: 100_000 },
    { accountId: gstAccount, creditCents: 5_000 },
    { accountId: rstAccount, creditCents: 7_000 },
  ]);

  const res = await app.request("http://localhost/api/accounting/ca-returns", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    gstHst: { line105CollectedCents: number; line109NetTaxCents: number };
    qst: unknown;
    pst: { jurisdiction: string; dueCents: number }[];
    notes: string[];
  };
  expect(body.gstHst.line105CollectedCents).toBe(5_000);
  expect(body.gstHst.line109NetTaxCents).toBe(5_000);
  expect(body.qst).toBeNull();
  expect(body.pst).toEqual([
    expect.objectContaining({ jurisdiction: "CA-MB", dueCents: 7_000 }),
  ]);

  const notes = body.notes.join(" ");
  // The words that matter: the zeroed federal lines, PST's refusal to
  // recover, the provincial commissions, and the date the forms were
  // checked — a return note without its date is a note going stale.
  expect(notes).toContain("line 109");
  expect(notes).toContain("recover nothing");
  expect(notes).toContain("15 September 2026");
  expect(notes).not.toContain("FPZ-500");
});

/**
 * The note that changes what somebody signs comes first.
 *
 * Canadian returns are read from each tax definition's own account, because
 * the country is three returns and a cent has to know which it belongs on.
 * The Shop has no tax definitions — one blended rate per place — so its tax
 * lands on the shared account and no return can see it. Found 2026-09-28.
 *
 * Reported rather than distributed: nothing here can know whether a blended
 * 12% is five points federal and seven provincial, and a guess would put a
 * wrong figure on a legal declaration.
 */
test("unplaced tax is the first thing the notes say", () => {
  const silent = caReturnNotes({
    currency: "CAD",
    gstHst: null,
    qst: null,
    pst: [],
    unbandedCents: 0,
    unplacedRates: [],
    unbandedRates: [],
  });
  expect(silent.some((n) => n.includes("no named tax"))).toBe(false);

  const short = caReturnNotes({
    currency: "CAD",
    gstHst: null,
    qst: null,
    pst: [],
    unbandedCents: 1_200,
    unplacedRates: [],
    unbandedRates: [],
  });
  // First, not buried: a reader who stops after one line has read this one.
  expect(short[0]).toContain("no named tax");
  // Written as money, as the warning above it on the screen writes it.
  expect(short[0]).toStartWith("$12.00 of sales tax");
  // And it says what to do about it rather than only that it happened.
  expect(short[0]).toContain("before you file");
});

/**
 * The note names everything the documents column counts.
 *
 * Till and shop sales were added to that column and the sentence under it
 * went on saying invoices and credit notes, so a business with a till read
 * a description of a figure that was not the one shown.
 */
test("the reconciliation note says till and shop sales are counted", () => {
  const notes = caReturnNotes({
    currency: "CAD",
    gstHst: null,
    qst: null,
    pst: [],
    unbandedCents: 0,
    unplacedRates: [],
    unbandedRates: [],
  });
  expect(notes.at(-1)).toContain("invoices and credit notes");
  expect(notes.at(-1)).toContain("till and shop sales");
});

/**
 * A rate with no jurisdiction is named in the notes, first, with what to do.
 */
test("tax under a rate with no jurisdiction leads the notes, by name", () => {
  const notes = caReturnNotes({
    currency: "CAD",
    gstHst: null,
    qst: null,
    pst: [],
    unbandedCents: 0,
    unplacedRates: [
      { definitionId: "x", name: "TVQ 9,975 %", collectedCents: 998 },
    ],
    unbandedRates: [],
  });
  expect(notes[0]).toStartWith('$9.98 under "TVQ 9,975 %"');
  expect(notes[0]).toContain("CA-QC for QST");
});

/**
 * The no-named-tax note says what the amount is, where that can be known.
 *
 * A Quebec invoice whose only tax was a blank "TVQ" posted $19.95 to the
 * shared account, and the note called it "usually a shop or till sale". And
 * a till sale at the Canada-wide 5% posted there until 2.0.8: that is GST,
 * and nothing said so to the person about to file.
 */
test("the no-named-tax note names an invoice's rate, and a 5% till sale as GST", () => {
  const base = {
    currency: "CAD",
    gstHst: null,
    qst: null,
    pst: [],
    unplacedRates: [],
  };
  const tvq = { definitionId: "x", name: "TVQ 9,975 %", collectedCents: 1_995 };

  const [all] = caReturnNotes({
    ...base,
    unbandedCents: 1_995,
    unbandedRates: [tvq],
  });
  expect(all).toStartWith("$19.95 of sales tax");
  expect(all).toContain(
    '$19.95 of it is from invoices whose only tax was "TVQ 9,975 %"',
  );
  // All of it is named, so nothing is left to guess at.
  expect(all).not.toContain("usually");
  expect(all).not.toContain("till");

  const [some] = caReturnNotes({
    ...base,
    unbandedCents: 2_495,
    unbandedRates: [tvq],
  });
  expect(some).toContain("The rest is usually one of three things");
  expect(some).toContain("that is GST, and belongs on line 105");

  const [none] = caReturnNotes({
    ...base,
    unbandedCents: 500,
    unbandedRates: [],
  });
  expect(none).toContain("It is usually one of three things");
  expect(none).toContain("before version 2.0.8");
  expect(none).toContain("An invoice whose only tax was a rate with no");
});

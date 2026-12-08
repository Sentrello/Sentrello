import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import type { LineTax } from "@sentrello/db/money";
import { lineCharges } from "@sentrello/db/money";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";

/**
 * Tax, in the four markets Sentrello sells into and no others.
 *
 * The preset routes need an organization, the same as every other route here.
 * The arithmetic needs none — and it is not this bundle's arithmetic.
 *
 * This file used to test a `taxOn` in `taxes.ts` that stacked simple rates and
 * then compound ones on the running total. Core's `lineCharges` has said the
 * same thing, in the same order, for longer — its own comment on
 * `LineTax.compound` names "the accounting side's stacking" as the thing it is
 * keeping step with — and two answers to what "compound" means would disagree
 * on every document in a province that stacks. Nothing in this bundle called
 * the local one. So the local one is gone and these assertions are pointed at
 * Core's, which is what makes them worth running: a change to how the platform
 * stacks tax now fails here, loudly, instead of silently parting company with
 * a copy nobody was watching.
 */
const taxOn = (netCents: number, rates: LineTax[]): number =>
  lineCharges(netCents, rates, false).charges.reduce(
    (sum, charge) => sum + charge.taxCents,
    0,
  );

const suffix = crypto.randomUUID().slice(0, 8);
const app = createModuleApp();

let headers: Headers;
let orgId: string;

const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  registerForTest(proAccounting, app);

  const signUp = await signUpAsOwner({
    email: `taxes-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Taxes ${suffix}`, slug: `taxes-${suffix}` },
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
  for (const entry of entries) {
    await db
      .delete(schema.journalLines)
      .where(eq(schema.journalLines.entryId, entry.id));
  }
  await db
    .delete(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  await db
    .delete(schema.accounts)
    .where(eq(schema.accounts.organizationId, orgId));
  await db
    .delete(schema.taxDefinitions)
    .where(eq(schema.taxDefinitions.organizationId, orgId));
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a compound rate is charged on the tax as well as the net", async () => {
  // 100.00 at 5% simple is 5.00; a 9.975% compound rate is charged on 105.00.
  expect(taxOn(10_000, [{ rateBp: 500 }])).toBe(500);
  expect(
    taxOn(10_000, [{ rateBp: 500 }, { rateBp: 998, compound: true }]),
  ).toBe(500 + Math.round((10_500 * 998) / 10000));
});

test("QST is 9.975% exactly, which basis points could not say", async () => {
  // $1,000.00 in Quebec: GST 5% and QST 9.975%, each rounded on the net.
  expect(taxOn(100_000, [{ ratePpm: 50_000 }, { ratePpm: 99_750 }])).toBe(
    5_000 + 9_975,
  );
  // The nearest basis point, 998, is 9.98% — five cents more per $1,000.
  expect(taxOn(100_000, [{ ratePpm: 99_750 }])).toBe(9_975);
  expect(taxOn(100_000, [{ rateBp: 998 }])).toBe(9_980);
});

test("Canada's presets seed the exact rate", async () => {
  await post("/api/accounting/taxes/presets", { regime: "ca" });
  const [qst] = await db
    .select()
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.organizationId, orgId),
        eq(schema.taxDefinitions.name, "QST 9.975%"),
      ),
    );
  expect(qst?.ratePpm).toBe(99_750);
  // The legacy column keeps the nearest whole figure for anything still
  // reading it.
  expect(qst?.rateBp).toBe(998);
});

test("a document with GST and QST balances in the ledger", async () => {
  // Each tax rounded on its own line's net, then posted as its own credit —
  // the entry throws if the pieces do not meet the total.
  const net = 123_456;
  const gst = taxOn(net, [{ ratePpm: 50_000 }]);
  const qst = taxOn(net, [{ ratePpm: 99_750 }]);
  expect(gst).toBe(6_173);
  expect(qst).toBe(12_315);

  // Core's own codes: this file had Accounts Receivable under 1200, which is
  // Inventory in the platform's chart.
  const ar = await ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable);
  const income = await ensureAccount(orgId, CORE_ACCOUNTS.salesIncome);
  const tax = await ensureAccount(orgId, CORE_ACCOUNTS.taxPayable);
  await postJournalEntry(orgId, "Invoice QC-0001", "invoice:qc-test", [
    { accountId: ar, debitCents: net + gst + qst },
    { accountId: income, creditCents: net },
    { accountId: tax, creditCents: gst },
    { accountId: tax, creditCents: qst },
  ]);

  const lines = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));
  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = lines.reduce((sum, l) => sum + l.creditCents, 0);
  expect(debits).toBe(141_944);
  expect(credits).toBe(141_944);
});

test("a regime's rates install once", async () => {
  const first = await post("/api/accounting/taxes/presets", { regime: "uk" });
  expect(((await first.json()) as { added: number }).added).toBeGreaterThan(0);
  const second = await post("/api/accounting/taxes/presets", { regime: "uk" });
  expect(((await second.json()) as { added: number }).added).toBe(0);

  const rows = await db
    .select({ name: schema.taxDefinitions.name })
    .from(schema.taxDefinitions)
    .where(eq(schema.taxDefinitions.organizationId, orgId));
  expect(rows.filter((row) => row.name === "VAT 20%")).toHaveLength(1);
});

/**
 * A retired preset is brought back by the press that would have added it.
 *
 * Skipped as already named, it stayed retired, and the screen that holds the
 * button lists only rates in use — so the press did nothing anybody could see.
 */
test("a regime's retired rate comes back, as the business left it", async () => {
  await post("/api/accounting/taxes/presets", { regime: "uk" });
  const vat = and(
    eq(schema.taxDefinitions.organizationId, orgId),
    eq(schema.taxDefinitions.name, "VAT 20%"),
  );
  await db
    .update(schema.taxDefinitions)
    .set({ active: false, description: "ours" })
    .where(vat);

  const res = await post("/api/accounting/taxes/presets", { regime: "uk" });
  expect(await res.json()).toMatchObject({ added: 0, restored: 1 });
  const rows = await db.select().from(schema.taxDefinitions).where(vat);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ active: true, description: "ours" });
});

test("a regime we do not sell into is refused", async () => {
  const res = await post("/api/accounting/taxes/presets", { regime: "au" });
  expect(res.status).toBe(400);
});

/**
 * The document's half of a rate is invoicing's, and said so.
 *
 * A name or a rate sent to the books' edit was answered 200 and left as it
 * was, and an edit with nothing in it reached the driver and came back a 500.
 */
test("a rate's name and figure are refused here by name, and an empty edit is a 400", async () => {
  const [rate] = await db
    .insert(schema.taxDefinitions)
    .values({ organizationId: orgId, name: `Edit ${suffix}`, rateBp: 500 })
    .returning();
  if (!rate) throw new Error("no rate");
  const send = (body: unknown) =>
    app.request(`http://localhost/api/accounting/taxes/${rate.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });

  for (const field of ["name", "ratePpm", "categoryCode", "active"]) {
    const res = await send({ compound: true, [field]: "x" });
    expect([field, res.status]).toEqual([field, 400]);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain(field);
    expect(error).toContain("/api/invoicing/taxes/:id");
  }
  expect((await send({})).status).toBe(400);

  const [after] = await db
    .select()
    .from(schema.taxDefinitions)
    .where(eq(schema.taxDefinitions.id, rate.id));
  expect([after?.name, after?.compound]).toEqual([`Edit ${suffix}`, false]);
});

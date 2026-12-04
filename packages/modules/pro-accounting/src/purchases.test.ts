import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { CORE_ACCOUNTS, ensureAccount } from "@sentrello/db/ledger";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import type { SentrelloModule } from "@sentrello/module-sdk";
import {
  createModuleApp,
  packAttachmentKey as packKey,
  registerForTest,
  storeAttachment,
} from "@sentrello/module-sdk";
import proAccounting from "./index";

/**
 * Bills, and the currency conversion and tenancy checks that ride on them.
 *
 * These ran beside the rest of the paid half before purchases moved into this
 * bundle; the order is kept because it is load-bearing — the standard chart
 * of accounts installed by the first test is what every later one posts
 * against, and the currency tests post real bills to prove the conversion
 * rather than calling the arithmetic directly.
 *
 * `money` is still needed here, and no longer for currency's sake — that
 * moved into this bundle too and answers from `proAccounting` now, same as
 * the bills above it. What is still the Free
 * half's is `/api/accounts` and `/api/accounts/standard`, which the first
 * test in this file uses to set up the chart everything else posts against.
 */

const suffix = crypto.randomUUID().slice(0, 8);

/**
 * The other business these tests intrude on, which has to be a real one.
 *
 * Each of them proves the same thing — that an id belonging to somebody
 * else is refused — by planting a row under a foreign organization and
 * watching the route turn it down. Since 2026-09-27 every business table
 * has a foreign key to `organizations`, so the planting itself fails
 * unless that organization exists, and the test then fails for a reason
 * that has nothing to do with what it asserts.
 *
 * Made once per file and taken away at the end; the cascade removes
 * whatever was planted under it.
 */
const intruderTarget = `intruder-target-${suffix}`;
beforeAll(async () => {
  await makeOrganization(intruderTarget);
});
afterAll(async () => {
  await dropOrganization(intruderTarget);
});

/**
 * The real Free half beside the bundle, the way an instance runs them.
 *
 * `money` is imported by path from the sibling checkout rather than
 * statically: a static import across the repository boundary pulls Core into
 * this build's project references, and `tsc -b` starts writing build output
 * into Core's source tree.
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
    email: `purchases-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Purchases ${suffix}`, slug: `purchases-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

/**
 * The foreign organizations these tests plant, so they can be taken away.
 *
 * `makeOrganization` without a matching drop strands a row per run, and
 * the `leftovers` gate is right to fail on it. Deleting the organization
 * is now all that is needed — the cascade added on 2026-09-27 takes
 * whatever was planted under it.
 */
const planted: string[] = [];
async function anotherBusiness(
  id: string = crypto.randomUUID(),
): Promise<string> {
  planted.push(id);
  return makeOrganization(id);
}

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
    [schema.taxDefinitions, schema.taxDefinitions.organizationId],
    [schema.exchangeRates, schema.exchangeRates.organizationId],
    [schema.ledgerSettings, schema.ledgerSettings.organizationId],
    [schema.contacts, schema.contacts.organizationId],
    [schema.accounts, schema.accounts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));

  // The planted organizations, and by cascade everything under them.
  if (planted.length) await dropOrganization(...planted);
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

test("none of purchases and payables exists without entitlement", async () => {
  // The loader never registers a Pro bundle on a Free instance, so these
  // paths do not exist there at all. This pins the second layer: a licence
  // that lapses while the process runs takes the routes with it.
  const lapsed = registerForTest(proAccounting, createModuleApp(), () => false);
  for (const path of [
    "/api/bills",
    "/api/vendor-credits",
    "/api/bank-payments",
    "/api/payees",
    "/api/contractors",
    "/api/recurring-bills",
  ]) {
    const res = await lapsed.request(`http://localhost${path}`, { headers });
    expect(res.status).toBe(404);
  }
});

// ---------------------------------------------------------------------------
// Bills
// ---------------------------------------------------------------------------

test("a draft bill is not in the books until it is approved", async () => {
  await post("/api/accounts/standard", {});
  const rent = await accountId("6100");

  const created = await post("/api/bills", {
    number: "SUP-1",
    billDate: "2024-02-01",
    lines: [
      {
        description: "February rent",
        unitPriceCents: 120_000,
        accountId: rent,
      },
    ],
  });
  expect(created.status).toBe(201);
  const { bill } = (await created.json()) as {
    bill: { id: string; totalCents: number; status: string };
  };
  expect(bill.totalCents).toBe(120_000);
  expect(bill.status).toBe("draft");

  expect((await journal()).some((l) => l.source === `bill:${bill.id}`)).toBe(
    false,
  );

  const approved = await post(`/api/bills/${bill.id}/approve`, {});
  expect(approved.status).toBe(200);

  const lines = (await journal()).filter((l) => l.source === `bill:${bill.id}`);
  expect(lines.some((l) => l.code === "6100" && l.debitCents === 120_000)).toBe(
    true,
  );
  expect(
    lines.some((l) => l.code === "2000" && l.creditCents === 120_000),
  ).toBe(true);
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(
    lines.reduce((s, l) => s + l.creditCents, 0),
  );
});

/**
 * A tax rate that is not this business's is refused, not read as reclaimable.
 *
 * It matched nothing, and nothing counts as tax that comes back — so a rate
 * from another business took that tax off what this one owes the authority.
 */
test("a bill naming a tax rate that is not ours is refused", async () => {
  for (const taxDefinitionId of [crypto.randomUUID(), "not-a-rate"]) {
    const res = await post("/api/bills", {
      lines: [
        {
          description: "Paper",
          unitPriceCents: 1000,
          taxRatePpm: 200_000,
          taxDefinitionId,
        },
      ],
    });
    expect(res.status).toBe(400);
  }
});

/**
 * The supplier's bill for goods a delivery already counted clears that debt.
 *
 * A delivery posts the stock against Stock Received, Not Billed. The bill,
 * coded to it, moves the debt to Accounts Payable — once — rather than adding
 * a second debt beside the first.
 */
test("a bill for delivered stock clears what the delivery left owing", async () => {
  const received = await ensureAccount(orgId, CORE_ACCOUNTS.receivedNotBilled);
  const created = await post("/api/bills", {
    lines: [
      { description: "40 mugs", unitPriceCents: 10_000, accountId: received },
    ],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);
  const lines = (await journal()).filter((l) => l.source === `bill:${bill.id}`);
  expect(lines.some((l) => l.code === "2050" && l.debitCents === 10_000)).toBe(
    true,
  );
  expect(lines.some((l) => l.code === "2000" && l.creditCents === 10_000)).toBe(
    true,
  );
});

test("approving twice is refused", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Once", unitPriceCents: 1000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(409);
});

/**
 * Tax that comes back is not a cost.
 *
 * VAT and GST are reclaimed, so they are a debit against what the business owes
 * the authority. US sales tax is not, so it is part of what the thing cost.
 * Posting the second as the first would overstate both the expense claim and
 * the refund.
 */
test("recoverable tax goes to the tax account and sales tax goes to the cost", async () => {
  const [vat] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `VAT ${suffix}`,
      rateBp: 2000,
      recoverable: true,
    })
    .returning();
  const [salesTax] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `Sales Tax ${suffix}`,
      rateBp: 1000,
      recoverable: false,
    })
    .returning();
  const software = await accountId("6500");

  const withVat = await post("/api/bills", {
    lines: [
      {
        description: "Hosting",
        unitPriceCents: 10_000,
        accountId: software,
        taxRateBp: 2000,
        taxDefinitionId: vat?.id,
      },
    ],
  });
  const first = (await withVat.json()) as { bill: { id: string } };
  await post(`/api/bills/${first.bill.id}/approve`, {});
  const vatLines = (await journal()).filter(
    (l) => l.source === `bill:${first.bill.id}`,
  );
  expect(
    vatLines.some((l) => l.code === "2200" && l.debitCents === 2_000),
  ).toBe(true);
  expect(
    vatLines.some((l) => l.code === "6500" && l.debitCents === 10_000),
  ).toBe(true);

  const withSalesTax = await post("/api/bills", {
    lines: [
      {
        description: "Desk",
        unitPriceCents: 10_000,
        accountId: software,
        taxRateBp: 1000,
        taxDefinitionId: salesTax?.id,
      },
    ],
  });
  const second = (await withSalesTax.json()) as { bill: { id: string } };
  await post(`/api/bills/${second.bill.id}/approve`, {});
  const sunkLines = (await journal()).filter(
    (l) => l.source === `bill:${second.bill.id}`,
  );
  // the whole 11,000 lands on the expense, and nothing on the tax account
  expect(
    sunkLines.some((l) => l.code === "6500" && l.debitCents === 11_000),
  ).toBe(true);
  expect(sunkLines.some((l) => l.code === "2200")).toBe(false);
  expect(sunkLines.reduce((s, l) => s + l.debitCents, 0)).toBe(
    sunkLines.reduce((s, l) => s + l.creditCents, 0),
  );
});

/**
 * Canada's input tax credits are read off each definition's own account.
 *
 * The GST/HST return computes line 108 from purchase debits on the
 * definition's `2200-<defid>` account, and the QST return reads line 208 the
 * same way — so a bill's recoverable Canadian tax has to land there, or the
 * business is shown more tax owing than it owes. PST never comes back and
 * must stay in the cost, exactly as before.
 */
test("a Canadian bill's GST lands on the definition's account and on the return", async () => {
  const [gst] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `GST 5% ${suffix}`,
      rateBp: 500,
      ratePpm: 50_000,
      recoverable: true,
      regime: "ca",
      jurisdiction: "CA",
    })
    .returning();
  if (!gst) throw new Error("no GST definition");
  const software = await accountId("6500");

  const created = await post("/api/bills", {
    lines: [
      {
        description: "Printer",
        unitPriceCents: 20_000,
        accountId: software,
        taxRatePpm: 50_000,
        taxDefinitionId: gst.id,
      },
    ],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});

  const code = `2200-${gst.id.slice(0, 8)}`;
  const lines = (await journal()).filter((l) => l.source === `bill:${bill.id}`);
  expect(lines.some((l) => l.code === code && l.debitCents === 1_000)).toBe(
    true,
  );
  expect(lines.some((l) => l.code === "2200")).toBe(false);
  expect(lines.some((l) => l.code === "6500" && l.debitCents === 20_000)).toBe(
    true,
  );
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(
    lines.reduce((s, l) => s + l.creditCents, 0),
  );

  // …and the return credits it back: the ITC is on line 108, no re-keying.
  const { caReturnsFor } = await import("@sentrello/db/ca-tax");
  const returns = await caReturnsFor(orgId);
  const line = returns.gstHst?.taxes.find((t) => t.definitionId === gst.id);
  expect(line?.paidOnPurchasesCents).toBe(1_000);
  expect(returns.gstHst?.line108ItcsCents).toBe(1_000);
});

test("a Quebec bill's QST reaches the QST return as an input tax refund", async () => {
  const [qst] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `QST 9.975% ${suffix}`,
      rateBp: 998,
      ratePpm: 99_750,
      recoverable: true,
      regime: "ca",
      jurisdiction: "CA-QC",
    })
    .returning();
  if (!qst) throw new Error("no QST definition");
  const software = await accountId("6500");

  const created = await post("/api/bills", {
    lines: [
      {
        description: "Desk, Montréal",
        unitPriceCents: 10_000,
        accountId: software,
        taxRatePpm: 99_750,
        taxDefinitionId: qst.id,
      },
    ],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});

  const code = `2200-${qst.id.slice(0, 8)}`;
  const lines = (await journal()).filter((l) => l.source === `bill:${bill.id}`);
  expect(lines.some((l) => l.code === code && l.debitCents === 998)).toBe(true);

  const { caReturnsFor } = await import("@sentrello/db/ca-tax");
  const returns = await caReturnsFor(orgId);
  const line = returns.qst?.taxes.find((t) => t.definitionId === qst.id);
  expect(line?.paidOnPurchasesCents).toBe(998);
  expect(returns.qst?.line208ItrsCents).toBe(998);
});

/**
 * A line on a half cent posts the cent the bill's total counted.
 *
 * 1.15 × 52.50 is 60.375. The total rounds it in integers to 60.38; the
 * expense was worked out through 1.15 as a fraction, which lands just under
 * the half, so it debited 60.37 against a payable of 60.38 and the ledger
 * refused to approve the bill at all.
 */
test("a bill line on a half cent approves and balances", async () => {
  const created = await post("/api/bills", {
    lines: [
      {
        description: "Cable, metres",
        quantityMilli: 1_150,
        unitPriceCents: 5_250,
      },
    ],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);

  const lines = (await journal()).filter((l) => l.source === `bill:${bill.id}`);
  expect(lines.some((l) => l.code === "2000" && l.creditCents === 6_038)).toBe(
    true,
  );
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(6_038);
});

test("PST on a bill is cost, never an input credit", async () => {
  const [pst] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `PST 7% ${suffix}`,
      rateBp: 700,
      ratePpm: 70_000,
      recoverable: false,
      regime: "ca",
      jurisdiction: "CA-BC",
    })
    .returning();
  if (!pst) throw new Error("no PST definition");
  const software = await accountId("6500");

  const created = await post("/api/bills", {
    lines: [
      {
        description: "Chair, Vancouver",
        unitPriceCents: 10_000,
        accountId: software,
        taxRatePpm: 70_000,
        taxDefinitionId: pst.id,
      },
    ],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});

  // The whole 10,700 is what the chair cost; no tax account is touched.
  const lines = (await journal()).filter((l) => l.source === `bill:${bill.id}`);
  expect(lines.some((l) => l.code === "6500" && l.debitCents === 10_700)).toBe(
    true,
  );
  expect(lines.some((l) => l.code.startsWith("2200"))).toBe(false);
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(
    lines.reduce((s, l) => s + l.creditCents, 0),
  );

  const { caReturnsFor } = await import("@sentrello/db/ca-tax");
  const returns = await caReturnsFor(orgId);
  const line = returns.pst
    .flatMap((r) => r.taxes)
    .find((t) => t.definitionId === pst.id);
  expect(line?.paidOnPurchasesCents).toBe(0);
});

/**
 * Nothing outside Canada moves.
 *
 * The exact posting sets are pinned line for line: a UK bill's VAT stays on
 * the shared 2200 the VAT return reads, and a US bill's sales tax stays in
 * the cost. If either set gains, loses or moves a line, this fails.
 */
test("UK and US bills post exactly as they did before Canada split", async () => {
  const [ukVat] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `UK VAT 20% ${suffix}`,
      rateBp: 2000,
      ratePpm: 200_000,
      recoverable: true,
      regime: "uk",
      jurisdiction: "GB",
    })
    .returning();
  const [usTax] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `Texas Sales Tax ${suffix}`,
      rateBp: 825,
      ratePpm: 82_500,
      recoverable: false,
      regime: "us",
      jurisdiction: "US-TX",
    })
    .returning();
  const software = await accountId("6500");

  const ukBill = await post("/api/bills", {
    lines: [
      {
        description: "Hosting, London",
        unitPriceCents: 10_000,
        accountId: software,
        taxRatePpm: 200_000,
        taxDefinitionId: ukVat?.id,
      },
    ],
  });
  const uk = (await ukBill.json()) as { bill: { id: string } };
  await post(`/api/bills/${uk.bill.id}/approve`, {});
  const ukLines = (await journal())
    .filter((l) => l.source === `bill:${uk.bill.id}`)
    .map(({ code, debitCents, creditCents }) => ({
      code,
      debitCents,
      creditCents,
    }))
    .sort((a, b) => a.code.localeCompare(b.code));
  expect(ukLines).toEqual([
    { code: "2000", debitCents: 0, creditCents: 12_000 },
    { code: "2200", debitCents: 2_000, creditCents: 0 },
    { code: "6500", debitCents: 10_000, creditCents: 0 },
  ]);

  const usBill = await post("/api/bills", {
    lines: [
      {
        description: "Chair, Austin",
        unitPriceCents: 10_000,
        accountId: software,
        taxRatePpm: 82_500,
        taxDefinitionId: usTax?.id,
      },
    ],
  });
  const us = (await usBill.json()) as { bill: { id: string } };
  await post(`/api/bills/${us.bill.id}/approve`, {});
  const usLines = (await journal())
    .filter((l) => l.source === `bill:${us.bill.id}`)
    .map(({ code, debitCents, creditCents }) => ({
      code,
      debitCents,
      creditCents,
    }))
    .sort((a, b) => a.code.localeCompare(b.code));
  expect(usLines).toEqual([
    { code: "2000", debitCents: 0, creditCents: 10_825 },
    { code: "6500", debitCents: 10_825, creditCents: 0 },
  ]);
});

test("paying a bill clears the payable and takes the money from cash", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Parts", unitPriceCents: 5_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});

  const paid = await post(`/api/bills/${bill.id}/payments`, {
    amountCents: 2_000,
  });
  expect(paid.status).toBe(201);
  expect(((await paid.json()) as { status: string }).status).toBe("partial");

  const rest = await post(`/api/bills/${bill.id}/payments`, {
    amountCents: 3_000,
  });
  expect(((await rest.json()) as { status: string }).status).toBe("paid");

  const lines = (await journal()).filter((l) =>
    l.source?.startsWith("bill-payment:"),
  );
  expect(lines.filter((l) => l.code === "2000").length).toBeGreaterThan(0);
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(
    lines.reduce((s, l) => s + l.creditCents, 0),
  );
});

test("paying more than is owed is refused", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Small", unitPriceCents: 1_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});
  const res = await post(`/api/bills/${bill.id}/payments`, {
    amountCents: 1_500,
  });
  expect(res.status).toBe(400);
});

/**
 * Withheld tax is owed to the authority, not to the supplier.
 *
 * The debt is settled in full either way, which is why Accounts Payable is
 * debited with the whole amount while the bank only pays the difference.
 */
test("tax withheld from a payment is credited to the tax account", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Contractor", unitPriceCents: 100_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});

  const paid = await post(`/api/bills/${bill.id}/payments`, {
    amountCents: 100_000,
    withheldCents: 20_000,
  });
  const { payment } = (await paid.json()) as { payment: { id: string } };
  const lines = (await journal()).filter(
    (l) => l.source === `bill-payment:${payment.id}`,
  );
  expect(lines.some((l) => l.code === "2000" && l.debitCents === 100_000)).toBe(
    true,
  );
  // Out of the bank: a bill is paid through it unless somebody says cash.
  expect(lines.some((l) => l.code === "1010" && l.creditCents === 80_000)).toBe(
    true,
  );
  expect(lines.some((l) => l.code === "2200" && l.creditCents === 20_000)).toBe(
    true,
  );
});

test("voiding an approved bill reverses what it posted", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Mistake", unitPriceCents: 7_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});

  const payableBefore = (await journal())
    .filter((l) => l.code === "2000")
    .reduce((sum, l) => sum + l.creditCents - l.debitCents, 0);

  const voided = await post(`/api/bills/${bill.id}/void`, {});
  expect(voided.status).toBe(200);

  const payableAfter = (await journal())
    .filter((l) => l.code === "2000")
    .reduce((sum, l) => sum + l.creditCents - l.debitCents, 0);
  expect(payableAfter).toBe(payableBefore - 7_000);
});

test("a bill that has been paid cannot simply be voided", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Settled", unitPriceCents: 4_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});
  await post(`/api/bills/${bill.id}/payments`, { amountCents: 4_000 });
  expect((await post(`/api/bills/${bill.id}/void`, {})).status).toBe(409);
});

test("a line priced in fractions of a cent is refused", async () => {
  const res = await post("/api/bills", {
    lines: [{ description: "Rounding", unitPriceCents: 12.5 }],
  });
  expect(res.status).toBe(400);
});

/**
 * The scan of what the supplier actually sent, attached to the bill it
 * belongs to and read back the way `receipts.ts` proves for a transaction —
 * now against `purchases.ts`, the file that has owned `bills` since this
 * route moved out of the Free half.
 */
test("a receipt can be attached to a bill and read back", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Paper towels", unitPriceCents: 500 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };

  const form = new FormData();
  form.append(
    "file",
    new File(["<script>alert(1)</script>"], "receipt.html", {
      type: "text/html",
    }),
  );
  const uploaded = await app.request(
    `http://localhost/api/bills/${bill.id}/receipt`,
    {
      method: "POST",
      headers: { cookie: headers.get("cookie") ?? "" },
      body: form,
    },
  );
  expect(uploaded.status).toBe(201);

  const got = await app.request(
    `http://localhost/api/bills/${bill.id}/receipt`,
    { headers },
  );
  expect(got.status).toBe(200);
  // Never text/html: an uploaded page served as one runs as this origin, with
  // the reader's session.
  expect(got.headers.get("content-type")).toBe("application/octet-stream");
  expect(got.headers.get("content-disposition")).toContain("attachment");

  const detached = await app.request(
    `http://localhost/api/bills/${bill.id}/receipt`,
    { method: "DELETE", headers },
  );
  expect(detached.status).toBe(200);
  expect(
    (
      await app.request(`http://localhost/api/bills/${bill.id}/receipt`, {
        headers,
      })
    ).status,
  ).toBe(404);
});

/**
 * A receipt over the limit is turned away while it is still arriving.
 *
 * The size was checked once the whole form had been read into memory, so a
 * forty-megabyte file was held in full to be told it was too large. A body
 * with no stated length, the way a chunked upload arrives, so nothing but
 * counting the bytes can stop it.
 */
test("an oversized receipt is refused before it is all read", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Gravel", unitPriceCents: 900 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };

  const boundary = "receipt-boundary";
  const head = new TextEncoder().encode(
    `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="big.jpg"\r\ncontent-type: image/jpeg\r\n\r\n`,
  );
  const chunk = new Uint8Array(64 * 1024).fill(0xff);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(head);
    },
    pull(controller) {
      if (sent >= 40 * 1024 * 1024) {
        controller.enqueue(new TextEncoder().encode(`\r\n--${boundary}--\r\n`));
        return controller.close();
      }
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const res = await app.request(
    `http://localhost/api/bills/${bill.id}/receipt`,
    {
      method: "POST",
      headers: {
        cookie: headers.get("cookie") ?? "",
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
      duplex: "half",
    } as RequestInit,
  );
  expect(res.status).toBe(413);
  expect(sent).toBeLessThan(20 * 1024 * 1024);
});

// ---------------------------------------------------------------------------
// Tenancy
// ---------------------------------------------------------------------------

test("another business's bills are invisible from here", async () => {
  // A real organization: every business table has a foreign key to
  // `organizations` since 2026-09-27, so a foreign id that owns nothing
  // cannot own a row either — and the point of these tests is that it owns
  // one this instance must not see.
  const theirs = await anotherBusiness(
    `other-org-${crypto.randomUUID().slice(0, 8)}`,
  );
  const [bill] = await db
    .insert(schema.bills)
    .values({
      organizationId: theirs,
      number: "THEIR-SECRET-BILL",
      status: "open",
      totalCents: 987_654,
    })
    .returning();

  for (const path of ["/api/bills", "/api/reports/accounts-payable"]) {
    const body = await (
      await app.request(`http://localhost${path}`, { headers })
    ).text();
    expect(body).not.toContain("THEIR-SECRET-BILL");
    expect(body).not.toContain("987654");
  }

  const stolen = await app.request(`http://localhost/api/bills/${bill?.id}`, {
    headers,
  });
  expect(stolen.status).toBe(404);

  await db.delete(schema.bills).where(eq(schema.bills.organizationId, theirs));
});

test("a receipt on another business's bill is not readable", async () => {
  // A real organization: every business table has a foreign key to
  // `organizations` since 2026-09-27, so a foreign id that owns nothing
  // cannot own a row either — and the point of these tests is that it owns
  // one this instance must not see.
  const theirs = await anotherBusiness(
    `other-org-${crypto.randomUUID().slice(0, 8)}`,
  );

  // A file that really is on disk, not a made-up path — see the same note on
  // the equivalent transaction test in index.test.ts.
  const stored = await storeAttachment(
    theirs,
    new File(["their private invoice"], "theirs.pdf"),
    "receipts",
  );
  const [bill] = await db
    .insert(schema.bills)
    .values({
      organizationId: theirs,
      number: "THEIR-RECEIPT-BILL",
      status: "open",
      totalCents: 500,
      receiptFileKey: packKey(stored.path, stored.name),
    })
    .returning();

  const res = await app.request(
    `http://localhost/api/bills/${bill?.id}/receipt`,
    { headers },
  );
  expect(res.status).toBe(404);
  expect(await res.text()).not.toContain("their private invoice");

  await db.delete(schema.bills).where(eq(schema.bills.organizationId, theirs));
});

/**
 * A bill's receipt is whatever was uploaded to it, never a key typed into the
 * create. The key unpacks to a path on disk, and one naming another business's
 * folder served that business's file as this bill's receipt.
 */
test("a bill cannot be created pointing at another business's receipt", async () => {
  const theirs = await anotherBusiness(
    `other-org-${crypto.randomUUID().slice(0, 8)}`,
  );
  const stored = await storeAttachment(
    theirs,
    new File(["their private invoice"], "theirs.pdf"),
    "receipts",
  );
  const created = await post("/api/bills", {
    lines: [{ description: "Timber", unitPriceCents: 500 }],
    receiptFileKey: packKey(stored.path, stored.name),
  });
  expect(created.status).toBe(201);
  const { bill } = (await created.json()) as {
    bill: { id: string; receiptFileKey: string | null };
  };
  expect(bill.receiptFileKey).toBeNull();
  const res = await app.request(
    `http://localhost/api/bills/${bill.id}/receipt`,
    { headers },
  );
  expect(res.status).toBe(404);
  expect(await res.text()).not.toContain("their private invoice");
});

// ---------------------------------------------------------------------------
// More than one currency
// ---------------------------------------------------------------------------

/**
 * A bill in euros is a debt of euros, and the books are kept in dollars.
 *
 * Everything about this is the arithmetic: the liability is recorded at the
 * rate on the day of the bill, the money leaves at the rate on the day it is
 * paid, and the difference is neither a cost the business chose nor income it
 * earned. Without somewhere for that difference to go, the payment entry
 * simply would not balance.
 */
test("a foreign bill is refused until there is a rate for it", async () => {
  const created = await post("/api/bills", {
    currency: "EUR",
    lines: [{ description: "Translation", unitPriceCents: 50_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  const refused = await post(`/api/bills/${bill.id}/approve`, {});
  expect(refused.status).toBe(400);

  const rate = await post("/api/accounting/currencies", {
    code: "EUR",
    rateMicro: 1_100_000,
    asOf: "2024-01-01",
  });
  expect(rate.status).toBe(201);

  const approved = await post(`/api/bills/${bill.id}/approve`, {});
  expect(approved.status).toBe(200);

  const lines = (await journal()).filter((l) => l.source === `bill:${bill.id}`);
  // 500.00 EUR at 1.1 is 550.00 in the books
  expect(lines.some((l) => l.code === "2000" && l.creditCents === 55_000)).toBe(
    true,
  );
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(
    lines.reduce((s, l) => s + l.creditCents, 0),
  );
});

test("the rate moving between the bill and the payment is an exchange difference", async () => {
  const created = await post("/api/bills", {
    currency: "EUR",
    billDate: "2024-02-01",
    lines: [{ description: "Filing agent", unitPriceCents: 100_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});

  // the euro is dearer by the time it is paid
  await post("/api/accounting/currencies", {
    code: "EUR",
    rateMicro: 1_200_000,
    asOf: "2024-03-01",
  });

  const paid = await post(`/api/bills/${bill.id}/payments`, {
    amountCents: 100_000,
    paidAt: "2024-03-05",
  });
  expect(paid.status).toBe(201);
  const { payment } = (await paid.json()) as { payment: { id: string } };

  const lines = (await journal()).filter(
    (l) => l.source === `bill-payment:${payment.id}`,
  );
  // the debt was 1,100.00; 1,200.00 left the bank; the 100.00 is the rate
  expect(lines.some((l) => l.code === "2000" && l.debitCents === 110_000)).toBe(
    true,
  );
  expect(
    lines.some((l) => l.code === "1010" && l.creditCents === 120_000),
  ).toBe(true);
  expect(lines.some((l) => l.code === "7000" && l.debitCents === 10_000)).toBe(
    true,
  );
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(
    lines.reduce((s, l) => s + l.creditCents, 0),
  );
});

/**
 * A foreign bill paid in three parts clears exactly the debt it recorded.
 *
 * 1.01 CHF at 1.5 is 1.515, posted as 1.52. Paid as 0.33, 0.33 and 0.35, each
 * converted on its own is 0.50, 0.50 and 0.53: 1.53 taken off a payable of
 * 1.52, and a paid bill left a cent below nothing on the balance sheet.
 */
test("a foreign bill paid in parts leaves nothing on the payable", async () => {
  await post("/api/accounting/currencies", {
    code: "CHF",
    rateMicro: 1_500_000,
    asOf: "2024-01-01",
  });
  const created = await post("/api/bills", {
    currency: "CHF",
    billDate: "2024-02-01",
    lines: [{ description: "Courier", unitPriceCents: 101 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);

  const sources = [`bill:${bill.id}`];
  for (const amountCents of [33, 33, 35]) {
    const paid = await post(`/api/bills/${bill.id}/payments`, {
      amountCents,
      paidAt: "2024-02-05",
    });
    expect(paid.status).toBe(201);
    const { payment } = (await paid.json()) as { payment: { id: string } };
    sources.push(`bill-payment:${payment.id}`);
  }

  const lines = (await journal()).filter((l) =>
    sources.includes(l.source ?? ""),
  );
  const payable = lines
    .filter((l) => l.code === "2000")
    .reduce((s, l) => s + l.creditCents - l.debitCents, 0);
  expect(payable).toBe(0);
  expect(lines.reduce((s, l) => s + l.debitCents, 0)).toBe(
    lines.reduce((s, l) => s + l.creditCents, 0),
  );
});

test("the currency the books are kept in cannot be changed once they have entries", async () => {
  const res = await app.request(
    "http://localhost/api/accounting/currencies/base",
    { method: "PUT", headers, body: JSON.stringify({ code: "GBP" }) },
  );
  expect(res.status).toBe(409);
});

test("a bill can never name another organization's supplier", async () => {
  const [stranger] = await db
    .insert(schema.contacts)
    .values({
      organizationId: intruderTarget,
      name: "Their Supplier",
      kind: "supplier",
    })
    .returning();
  if (!stranger) throw new Error("could not create the foreign contact");

  await post("/api/accounts/standard", {});
  const rent = await accountId("6100");
  const res = await post("/api/bills", {
    vendorId: stranger.id,
    billDate: "2026-02-01",
    lines: [
      { description: "Their rent", unitPriceCents: 1_000, accountId: rent },
    ],
  });
  expect(res.status).toBe(404);

  await db.delete(schema.contacts).where(eq(schema.contacts.id, stranger.id));
});

test("a Quebec bill is taxed at exactly 9.975%", async () => {
  const software = await accountId("6500");
  const res = await post("/api/bills", {
    lines: [
      {
        description: "Hosting, Quebec",
        unitPriceCents: 100_000,
        accountId: software,
        // Millionths — 9.98%, the nearest basis point, would owe 5¢ more.
        taxRatePpm: 99_750,
      },
    ],
  });
  const { bill } = (await res.json()) as {
    bill: { id: string; taxCents: number; totalCents: number };
  };
  expect(bill.taxCents).toBe(9_975);
  expect(bill.totalCents).toBe(109_975);

  // The stored line keeps both units: millionths as the truth, the nearest
  // basis point for anything still reading the old column.
  const [line] = await db
    .select()
    .from(schema.billLines)
    .where(eq(schema.billLines.billId, bill.id));
  expect(line?.taxRatePpm).toBe(99_750);
  expect(line?.taxRateBp).toBe(998);
});

test("a bill line sent in basis points still totals what it always did", async () => {
  const software = await accountId("6500");
  const res = await post("/api/bills", {
    lines: [
      {
        description: "Licence",
        unitPriceCents: 45_000,
        accountId: software,
        taxRateBp: 875,
      },
    ],
  });
  const { bill } = (await res.json()) as { bill: { totalCents: number } };
  expect(bill.totalCents).toBe(48_938); // 45,000 + 8.75%, rounded — unchanged
});

/**
 * Money leaving the business, and the entry that records it leaving.
 *
 * Paying a bill was three commits: the payment row, the journal entry, then
 * the bill's status. The ledger refuses a date inside a closed period — which
 * is the whole point of closing one — and by then the payment row was written
 * and committed. The bill said money had gone to the supplier and the books
 * had never heard of it, on a screen that reconciles against the bank.
 *
 * One commit now, so a refusal leaves the bill exactly as it was found.
 */
test("a payment into a closed period leaves no payment and no entry", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Timber", unitPriceCents: 8_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});

  const entriesBefore = (await journal()).length;

  await db
    .insert(schema.ledgerSettings)
    .values({ organizationId: orgId, closedThrough: new Date() })
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: new Date() },
    });

  try {
    const refused = await post(`/api/bills/${bill.id}/payments`, {
      amountCents: 8_000,
    });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("closed");

    // No payment row, so the supplier is not shown as settled.
    const payments = await db
      .select({ id: schema.billPayments.id })
      .from(schema.billPayments)
      .where(
        and(
          eq(schema.billPayments.organizationId, orgId),
          eq(schema.billPayments.billId, bill.id),
        ),
      );
    expect(payments).toEqual([]);

    // And nothing in the books either way.
    expect((await journal()).length).toBe(entriesBefore);

    const [row] = await db
      .select({ status: schema.bills.status })
      .from(schema.bills)
      .where(eq(schema.bills.id, bill.id));
    expect(row?.status).toBe("open");
  } finally {
    await db
      .update(schema.ledgerSettings)
      .set({ closedThrough: null })
      .where(eq(schema.ledgerSettings.organizationId, orgId));
  }
});

/**
 * A void the books refuse leaves the bill as it was.
 *
 * The bill was marked void in one commit and its entry reversed in another.
 * Voided on a day the books are closed through — a year-end closed on the
 * 31st, the bill voided that afternoon — the ledger refused the reversal
 * after the void had committed: a void bill with its payable still standing,
 * and pressing again answered "already void" and reversed nothing, ever.
 */
test("a void into a closed period leaves the bill open and its entry standing", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Plaster", unitPriceCents: 6_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});
  const entriesBefore = (await journal()).length;

  await db
    .insert(schema.ledgerSettings)
    .values({ organizationId: orgId, closedThrough: new Date() })
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: new Date() },
    });
  try {
    const refused = await post(`/api/bills/${bill.id}/void`, {});
    expect(refused.status).toBe(409);
    const [row] = await db
      .select({ status: schema.bills.status })
      .from(schema.bills)
      .where(eq(schema.bills.id, bill.id));
    expect(row?.status).toBe("open");
    expect((await journal()).length).toBe(entriesBefore);
  } finally {
    await db
      .update(schema.ledgerSettings)
      .set({ closedThrough: null })
      .where(eq(schema.ledgerSettings.organizationId, orgId));
  }
});

// ---------------------------------------------------------------------------
// The list itself
// ---------------------------------------------------------------------------

/**
 * The bills list, which used to answer one question and return everything.
 *
 * It took a `status` and nothing else, with no limit of any kind — the shape
 * the journal was in before it was paged, and it fails the same way: a
 * business five years in has thousands of bills and the screen renders the
 * lot.
 *
 * Paging stays opt-in, so a caller that names no page still gets everything.
 * That is not tidiness — several callers inside this bundle read the whole
 * list, and a route that silently started returning the first twenty-five
 * would make each of them quietly wrong rather than obviously broken.
 */
interface BillsPage {
  bills: { id: string; number: string | null; totalCents: number }[];
  total: number;
  page?: number;
}

test("the list pages, and says how many there are altogether", async () => {
  const expense = await accountId("6000");
  for (const [i, number] of ["LIST-1", "LIST-2", "LIST-3"].entries()) {
    const made = await post("/api/bills", {
      number,
      billDate: `2026-0${i + 1}-15T00:00:00.000Z`,
      lines: [
        { description: number, unitPriceCents: 1_000, accountId: expense },
      ],
    });
    expect(made.status).toBe(201);
  }

  const first = await get<BillsPage>("/api/bills?page=1&perPage=2");
  expect(first.bills.length).toBe(2);
  expect(first.total).toBeGreaterThanOrEqual(3);

  const second = await get<BillsPage>("/api/bills?page=2&perPage=2");
  // The same total, a different page of it — and no row on both pages.
  expect(second.total).toBe(first.total);
  const overlap = second.bills.filter((b) =>
    first.bills.some((f) => f.id === b.id),
  );
  expect(overlap).toEqual([]);
});

test("asking for no page still returns the whole list", async () => {
  const all = await get<BillsPage>("/api/bills");
  expect(all.bills.length).toBe(all.total);
  // Nothing claims to be on a page when none was asked for.
  expect(all.page).toBeUndefined();
});

test("search narrows by the supplier's own reference", async () => {
  const found = await get<BillsPage>("/api/bills?q=LIST-2&page=1&perPage=25");
  expect(found.bills.map((b) => b.number)).toEqual(["LIST-2"]);
  // The count is of what matched, which is what a pager divides by.
  expect(found.total).toBe(1);
});

/**
 * A search term is a term, not a pattern.
 *
 * `%` and `_` are wildcards to `ilike`, so a reference containing one — and
 * supplier references contain anything — would match rows it has nothing to
 * do with, or every row in the table.
 */
test("a per cent sign in a reference is a per cent sign", async () => {
  const expense = await accountId("6000");
  await post("/api/bills", {
    number: "50% DEPOSIT",
    lines: [
      { description: "Deposit", unitPriceCents: 5_000, accountId: expense },
    ],
  });
  const found = await get<BillsPage>("/api/bills?q=50%25&page=1&perPage=25");
  expect(found.bills.map((b) => b.number)).toEqual(["50% DEPOSIT"]);
});

test("a sort the list does not offer is ignored rather than refused", async () => {
  const res = await app.request(
    "http://localhost/api/bills?sort=notes;drop&order=asc&page=1&perPage=5",
    { headers },
  );
  expect(res.status).toBe(200);
});

test("oldest first is the same list in the other order", async () => {
  const newest = await get<BillsPage>(
    "/api/bills?sort=billDate&order=desc&page=1&perPage=100",
  );
  const oldest = await get<BillsPage>(
    "/api/bills?sort=billDate&order=asc&page=1&perPage=100",
  );
  expect(oldest.total).toBe(newest.total);
  expect(oldest.bills.map((b) => b.id)).toEqual(
    [...newest.bills.map((b) => b.id)].reverse(),
  );
});

// ---------------------------------------------------------------------------
// Ten presses at once
//
// Each of these fires the same request ten times together, the way a double
// click, a retry and a second person at another desk arrive. The check in
// front of each write is a read, so these pass only where the write itself
// decides.
// ---------------------------------------------------------------------------

const TEN = Array.from({ length: 10 });

async function approvedBill(cents: number) {
  const created = await post("/api/bills", {
    lines: [{ description: "Raced", unitPriceCents: cents }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  return bill.id;
}

const entriesFrom = async (source: string) =>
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

test("ten approvals at once put the bill in the books once", async () => {
  const id = await approvedBill(7_000);
  const answers = await Promise.all(
    TEN.map(() => post(`/api/bills/${id}/approve`, {})),
  );
  expect(answers.filter((r) => r.status === 200).length).toBe(1);
  expect(answers.filter((r) => r.status === 409).length).toBe(9);
  expect(await entriesFrom(`bill:${id}`)).toBe(1);
}, 30_000);

test("ten payments of the whole balance at once pay it once", async () => {
  const id = await approvedBill(4_000);
  expect((await post(`/api/bills/${id}/approve`, {})).status).toBe(200);
  const answers = await Promise.all(
    TEN.map(() => post(`/api/bills/${id}/payments`, { amountCents: 4_000 })),
  );
  expect(answers.filter((r) => r.status === 201).length).toBe(1);
  const paid = await db
    .select({ amountCents: schema.billPayments.amountCents })
    .from(schema.billPayments)
    .where(eq(schema.billPayments.billId, id));
  expect(paid.reduce((s, p) => s + p.amountCents, 0)).toBe(4_000);
}, 30_000);

test("ten voids at once reverse the bill once", async () => {
  const id = await approvedBill(3_000);
  expect((await post(`/api/bills/${id}/approve`, {})).status).toBe(200);
  const [entry] = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `bill:${id}`),
      ),
    );
  if (!entry) throw new Error("the approval posted nothing");
  const answers = await Promise.all(
    TEN.map(() => post(`/api/bills/${id}/void`, {})),
  );
  expect(answers.every((r) => r.status === 200)).toBe(true);
  expect(await entriesFrom(`reversal:${entry.id}`)).toBe(1);
}, 30_000);

// ---------------------------------------------------------------------------
// Archived accounts
// ---------------------------------------------------------------------------

/** Archives one of this business's accounts, as the chart's Archive does. */
const archive = (id: string) =>
  db
    .update(schema.accounts)
    .set({ archivedAt: new Date() })
    .where(
      and(
        eq(schema.accounts.id, id),
        eq(schema.accounts.organizationId, orgId),
      ),
    );

/**
 * Archived is closed to new money.
 *
 * The chart hides an archived account, so a bill posted into one is a cost
 * the profit and loss counts and nobody can find. Refused by the account's
 * name, because "not one of yours" about their own account sends somebody
 * looking for a typo.
 */
test("a new bill line to an archived expense account is refused by name", async () => {
  const storage = await ensureAccount(orgId, {
    code: "6971",
    name: "Old storage unit",
    type: "expense",
  });
  await archive(storage);

  const res = await post("/api/bills", {
    lines: [
      { description: "Storage", unitPriceCents: 9_000, accountId: storage },
    ],
  });
  expect(res.status).toBe(400);
  const { error } = (await res.json()) as { error: string };
  expect(error).toContain("Old storage unit");
  expect(error).toContain("archived");
});

/**
 * And a draft written before the account was archived is refused at approval.
 *
 * A draft posts nothing, so it has nothing to keep: approval is its first
 * posting, and a schedule's copy of last year's rent is exactly this case.
 */
test("approving a draft whose account was archived since is refused by name", async () => {
  const kennel = await ensureAccount(orgId, {
    code: "6972",
    name: "Kennel hire",
    type: "expense",
  });
  const created = await post("/api/bills", {
    lines: [{ description: "Hire", unitPriceCents: 3_000, accountId: kennel }],
  });
  expect(created.status).toBe(201);
  const { bill } = (await created.json()) as { bill: { id: string } };
  await archive(kennel);

  const approved = await post(`/api/bills/${bill.id}/approve`, {});
  expect(approved.status).toBe(409);
  expect(((await approved.json()) as { error: string }).error).toContain(
    "Kennel hire",
  );
  expect((await journal()).some((l) => l.source === `bill:${bill.id}`)).toBe(
    false,
  );
});

/**
 * A bill already in the books on an account archived since is still paid and
 * still voided: both are corrections of what it posted, and neither puts new
 * money into the archived account. Archiving last year's van costs must not
 * send somebody to restore an account to pay the last invoice for it.
 */
test("a bill already on an archived account can still be paid and voided", async () => {
  const van = await ensureAccount(orgId, {
    code: "6973",
    name: "Old van",
    type: "expense",
  });
  const make = async () => {
    const created = await post("/api/bills", {
      lines: [{ description: "Van", unitPriceCents: 6_000, accountId: van }],
    });
    const { bill } = (await created.json()) as { bill: { id: string } };
    expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);
    return bill.id;
  };
  const toPay = await make();
  const toVoid = await make();
  await archive(van);

  const paid = await post(`/api/bills/${toPay}/payments`, {
    amountCents: 6_000,
  });
  expect(paid.status).toBe(201);
  expect(((await paid.json()) as { status: string }).status).toBe("paid");

  expect((await post(`/api/bills/${toVoid}/void`, {})).status).toBe(200);
  // The void took the cost back off the archived account.
  const onVan = (await journal()).filter((l) => l.code === "6973");
  expect(onVan.reduce((s, l) => s + l.debitCents - l.creditCents, 0)).toBe(
    6_000,
  );
});

/** Paying a bill out of an archived bank account is new money leaving it. */
test("a payment out of an archived account is refused by name", async () => {
  const created = await post("/api/bills", {
    lines: [{ description: "Fuel", unitPriceCents: 2_500 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post(`/api/bills/${bill.id}/approve`, {});
  const closedBank = await ensureAccount(orgId, {
    code: "1095",
    name: "Closed savings",
    type: "asset",
  });
  await archive(closedBank);

  const res = await post(`/api/bills/${bill.id}/payments`, {
    amountCents: 2_500,
    paidThroughAccountId: closedBank,
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "Closed savings",
  );
});

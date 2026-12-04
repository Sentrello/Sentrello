import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { dropOrganization } from "@sentrello/db/testing";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";

/**
 * Figures bigger than the record they go in.
 *
 * Every amount here lands in a 32-bit column, which holds 2,147,483,647 cents —
 * a little over twenty-one million. A building, a revenue line's budget for
 * the year, a transfer between two treasury accounts: none of them is absurd
 * for a business of a few hundred people, and each one reached the insert,
 * where the database said "integer out of range" and the person typing was
 * told the software had broken. Now each is refused with a 400 naming the
 * field, before anything is posted, and nothing is left behind.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = createModuleApp();
const TOO_BIG = 3_000_000_000;

let headers: Headers;
let orgId: string;
let building = "";
let accumulated = "";
let depreciation = "";
let bank = "";
let savings = "";
let rent = "";

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

async function account(code: string, name: string, type: string) {
  const res = await post("/api/accounts", { code, name, type });
  const { account: made } = (await res.json()) as { account: { id: string } };
  return made.id;
}

/** A refusal, and the field it names. */
async function refused(res: Response, field: string) {
  expect(res.status).toBe(400);
  const { error } = (await res.json()) as { error: string };
  expect(error).toContain(field);
}

async function entries() {
  return db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
}

beforeAll(async () => {
  registerForTest(proAccounting, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  registerForTest(money, app);

  const signUp = await signUpAsOwner({
    email: `too-big-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Too big ${suffix}`, slug: `too-big-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  building = await account("1600", "Buildings", "asset");
  accumulated = await account("1690", "Accumulated depreciation", "asset");
  depreciation = await account("6500", "Depreciation", "expense");
  bank = await account("1010", "Operating account", "asset");
  savings = await account("1020", "Reserve account", "asset");
  rent = await account("6100", "Rent", "expense");
});

afterAll(async () => {
  const made = await entries();
  for (const entry of made) {
    await db
      .delete(schema.journalLines)
      .where(eq(schema.journalLines.entryId, entry.id));
  }
  await dropOrganization(orgId);
});

test("a thirty-million building is refused by name, and nothing is posted", async () => {
  const res = await post("/api/fixed-assets", {
    name: "Head office",
    costCents: TOO_BIG,
    salvageCents: 0,
    acquiredOn: "2026-01-10T00:00:00Z",
    lifeMonths: 600,
    assetAccountId: building,
    expenseAccountId: depreciation,
    accumulatedAccountId: accumulated,
  });
  await refused(res, "costCents");
  expect(await entries()).toHaveLength(0);
});

test("a budget line of thirty million is refused by name", async () => {
  const made = await post("/api/budgets", { name: "2027", year: 2027 });
  const { budget } = (await made.json()) as { budget: { id: string } };
  const res = await req(`/api/budgets/${budget.id}/lines`, {
    method: "PUT",
    body: JSON.stringify({
      lines: [{ accountId: rent, month: 0, amountCents: TOO_BIG }],
    }),
  });
  await refused(res, "lines[0].amountCents");
});

test("a journal entry, a transfer and a statement balance past the ceiling are refused", async () => {
  await refused(
    await post("/api/journal/entries", {
      memo: "Too big",
      lines: [
        { accountId: savings, debitCents: TOO_BIG },
        { accountId: bank, creditCents: TOO_BIG },
      ],
    }),
    "lines[0].debitCents",
  );
  await refused(
    await post("/api/transfers", {
      fromAccountId: bank,
      toAccountId: savings,
      amountCents: TOO_BIG,
    }),
    "amountCents",
  );
  await refused(
    await post("/api/reconciliations", {
      accountId: bank,
      statementDate: "2026-08-31T00:00:00Z",
      statementBalanceCents: TOO_BIG,
    }),
    "statementBalanceCents",
  );
  expect(await entries()).toHaveLength(0);
});

test("a bill whose lines fit and whose total does not is refused", async () => {
  await refused(
    await post("/api/bills", {
      lines: [
        {
          description: "Plant",
          quantityMilli: 1000,
          unitPriceCents: TOO_BIG,
          accountId: rent,
        },
      ],
    }),
    "lines[0].unitPriceCents",
  );

  // Two lines of fifteen million: each fits, the bill does not.
  const line = {
    description: "Half of the plant",
    quantityMilli: 1000,
    unitPriceCents: 1_500_000_000,
    accountId: rent,
  };
  await refused(await post("/api/bills", { lines: [line, line] }), "lines");
  const bills = await db
    .select({ id: schema.bills.id })
    .from(schema.bills)
    .where(eq(schema.bills.organizationId, orgId));
  expect(bills).toHaveLength(0);
});

test("a statement line too big to keep is set aside, and the rest import", async () => {
  const csv = [
    "Date,Description,Amount",
    "2026-03-01,Customer payment,125.00",
    '2026-03-02,Sale of the old site,"30,000,000.00"',
  ].join("\n");
  const res = await req("/api/bank-imports?filename=big.csv", {
    method: "POST",
    body: csv,
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    importedCount: number;
    rejected: { line: number; reason: string }[];
  };
  expect(body.importedCount).toBe(1);
  expect(body.rejected).toEqual([
    {
      line: 3,
      reason: 'amount "30,000,000.00" is more than one record can hold',
    },
  ]);
});

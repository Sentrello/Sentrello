import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import { budgetedFor } from "./budgets";
import proAccounting from "./index";

/**
 * A figure per account, against what the ledger says actually happened.
 *
 * These ran beside the rest of the paid half before budgets moved into this
 * bundle; the fixture — the standard chart, and a February rent bill posted
 * and approved — is built here rather than inherited, the same way the
 * banking suite builds its own rather than depending on state left by tests
 * elsewhere in the file it used to share.
 */
const suffix = crypto.randomUUID().slice(0, 8);

/**
 * The real Free half beside the bundle, the way an instance runs them.
 *
 * `/api/accounts/standard` is the Free half's; `/api/bills` and its approval
 * route answer from `proAccounting` itself now that purchases have arrived
 * — both still register on one app, exactly as the host loads them. `money`
 * is imported by path from the sibling checkout rather than
 * statically: a static import across the repository boundary pulls Core
 * into this build's project references, and `tsc -b` starts writing build
 * output into Core's source tree.
 */
const app = createModuleApp();

let headers: Headers;
let orgId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });
const get = async <T>(path: string): Promise<T> => {
  const res = await req(path);
  return (await res.json()) as T;
};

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

beforeAll(async () => {
  registerForTest(proAccounting, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  registerForTest(money, app);

  const signUp = await signUpAsOwner({
    email: `budgets-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Budgets ${suffix}`, slug: `budgets-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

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
  const { bill } = (await created.json()) as { bill: { id: string } };
  const approved = await post(`/api/bills/${bill.id}/approve`, {});
  if (approved.status !== 200) {
    throw new Error("the February rent bill did not approve");
  }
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
  const budgets = await db
    .select({ id: schema.budgets.id })
    .from(schema.budgets)
    .where(eq(schema.budgets.organizationId, orgId));
  if (budgets.length > 0) {
    await db.delete(schema.budgetLines).where(
      inArray(
        schema.budgetLines.budgetId,
        budgets.map((b) => b.id),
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
    [schema.bills, schema.bills.organizationId],
    [schema.budgets, schema.budgets.organizationId],
    [schema.accounts, schema.accounts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a budget reads against what the ledger says happened", async () => {
  const rent = await accountId("6100");
  const created = await post("/api/budgets", { name: "2024", year: 2024 });
  const { budget } = (await created.json()) as { budget: { id: string } };

  const set = await app.request(
    `http://localhost/api/budgets/${budget.id}/lines`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        lines: [{ accountId: rent, month: 0, amountCents: 1_500_000 }],
      }),
    },
  );
  expect(set.status).toBe(200);

  const actuals = await get<{
    rows: {
      accountId: string;
      budgetedCents: number;
      actualCents: number;
      varianceCents: number;
    }[];
  }>(`/api/budgets/${budget.id}/actuals`);
  const line = actuals.rows.find((row) => row.accountId === rent);
  // the February rent bill, approved above, is the only 2024 spend on it
  expect(line?.budgetedCents).toBe(1_500_000);
  expect(line?.actualCents).toBe(120_000);
  expect(line?.varianceCents).toBe(1_380_000);
});

/**
 * A line's month and amount are read, not coerced. `Number([])` is 0, so a
 * list sent for the month set the whole year's figure, and one sent for the
 * amount budgeted nothing; both answered 200.
 */
test("a budget line's month or amount sent as a list is refused", async () => {
  const rent = await accountId("6100");
  const created = await post("/api/budgets", { name: "Shapes", year: 2024 });
  const { budget } = (await created.json()) as { budget: { id: string } };
  for (const [field, line] of [
    ["lines[0].month", { accountId: rent, month: [], amountCents: 100 }],
    ["lines[0].amountCents", { accountId: rent, month: 1, amountCents: [] }],
    ["lines[0].accountId", { accountId: {}, month: 1, amountCents: 100 }],
  ] as const) {
    const res = await app.request(
      `http://localhost/api/budgets/${budget.id}/lines`,
      { method: "PUT", headers, body: JSON.stringify({ lines: [line] }) },
    );
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
});

/**
 * A month of a budget, against that month of the ledger.
 *
 * A yearly figure is spread evenly when a single month is asked for: a
 * business that budgets 12,000 for rent has budgeted 1,000 for March whether
 * or not it said so. A figure set for March itself wins over the spread.
 */
test("a budget reads by month as well as by year", async () => {
  const rent = await accountId("6100");
  const created = await post("/api/budgets", { name: "Monthly", year: 2024 });
  const { budget } = (await created.json()) as { budget: { id: string } };

  await app.request(`http://localhost/api/budgets/${budget.id}/lines`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      lines: [
        { accountId: rent, month: 0, amountCents: 1_200_000 },
        { accountId: rent, month: 2, amountCents: 150_000 },
      ],
    }),
  });

  const year = await get<{
    month: number | null;
    rows: { accountId: string; budgetedCents: number; actualCents: number }[];
  }>(`/api/budgets/${budget.id}/actuals`);
  expect(year.month).toBeNull();
  expect(year.rows.find((r) => r.accountId === rent)?.budgetedCents).toBe(
    1_350_000,
  );

  // February: the month's own figure plus a twelfth of the year's
  const february = await get<{
    month: number | null;
    rows: { accountId: string; budgetedCents: number; actualCents: number }[];
  }>(`/api/budgets/${budget.id}/actuals?month=2`);
  expect(february.month).toBe(2);
  const line = february.rows.find((r) => r.accountId === rent);
  expect(line?.budgetedCents).toBe(150_000 + 100_000);
  // and only February's spending — the rent bill approved earlier is dated
  // the 1st of February
  expect(line?.actualCents).toBe(120_000);

  const march = await get<{
    rows: { accountId: string; actualCents: number }[];
  }>(`/api/budgets/${budget.id}/actuals?month=3`);
  expect(march.rows.find((r) => r.accountId === rent)?.actualCents ?? 0).toBe(
    0,
  );
});

test("a year's budget read month by month adds back up to the year", () => {
  // 1,000.00 for the year does not divide by twelve: 83.33 rounded twelve
  // times is 999.96, four cents the monthly figures never mention.
  const lines = [{ accountId: "rent", month: 0, amountCents: 100_000 }];
  const months = Array.from({ length: 12 }, (_, i) =>
    budgetedFor(lines, "rent", i + 1),
  );
  expect(months.reduce((sum, n) => sum + n, 0)).toBe(100_000);
  for (const cents of months) expect([8333, 8334]).toContain(cents);
});

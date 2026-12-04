import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, like, schema } from "@sentrello/db";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import { depreciate } from "./fixed-assets";
import proAccounting from "./index";

/**
 * A day posted against a closed period, away from UTC.
 *
 * Every day here is stored as midnight UTC, and the ledger read it as an
 * instant: in New York midnight UTC on 1 September is the evening of 31
 * August, so a business closed through August was refused a bill, or a
 * journal, dated the first open day. East of UTC it went the other way: a
 * depreciation slice dated 23:59:59Z on 31 August is already September in
 * Berlin, and slipped into a closed month.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = createModuleApp();

let headers: Headers;
let orgId: string;
let cash = "";
let expenses = "";

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

async function account(code: string, name: string, type: string) {
  const res = await post("/api/accounts", { code, name, type });
  const { account: made } = (await res.json()) as { account: { id: string } };
  return made.id;
}

async function livesIn(timezone: string) {
  await db
    .update(schema.organizations)
    .set({ timezone })
    .where(eq(schema.organizations.id, orgId));
}

beforeAll(async () => {
  registerForTest(proAccounting, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  registerForTest(money, app);

  const signUp = await signUpAsOwner({
    email: `closed-day-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Closed day ${suffix}`, slug: `closed-day-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  cash = await account("1000", "Cash", "asset");
  expenses = await account("5000", "Expenses", "expense");

  // Closed through the last day of August.
  await db.insert(schema.ledgerSettings).values({
    organizationId: orgId,
    closedThrough: new Date("2026-08-31T00:00:00Z"),
  });
});

afterAll(async () => {
  if (orgId) {
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, orgId));
  }
});

const journal = (postedAt: string) =>
  post("/api/journal/entries", {
    memo: `Dated ${postedAt}`,
    postedAt,
    lines: [
      { accountId: expenses, debitCents: 100 },
      { accountId: cash, creditCents: 100 },
    ],
  });

async function approvedBill(billDate: string) {
  const created = await post("/api/bills", {
    billDate,
    lines: [{ description: "Rent", unitPriceCents: 1000, accountId: expenses }],
  });
  expect(created.status).toBe(201);
  const { bill } = (await created.json()) as { bill: { id: string } };
  return post(`/api/bills/${bill.id}/approve`, {});
}

test("New York: a journal dated the first open day posts, the last closed day is refused", async () => {
  await livesIn("America/New_York");
  expect((await journal("2026-09-01")).status).toBe(201);
  expect((await journal("2026-08-31")).status).toBe(409);
});

test("New York: a bill dated the first open day posts, the last closed day is refused", async () => {
  await livesIn("America/New_York");
  expect((await approvedBill("2026-09-01")).status).toBe(200);
  expect((await approvedBill("2026-08-31")).status).toBe(409);
});

test("depreciation for a closed month is refused in Berlin, the open month posts", async () => {
  await livesIn("Europe/Berlin");
  const made = await post("/api/fixed-assets", {
    name: "Van",
    costCents: 120_000,
    salvageCents: 0,
    acquiredOn: "2026-07-10",
    lifeMonths: 12,
    assetAccountId: await account("1500", "Vehicles", "asset"),
    expenseAccountId: expenses,
    accumulatedAccountId: await account("1590", "Depreciation", "asset"),
  });
  expect(made.status).toBe(201);
  const { asset } = (await made.json()) as { asset: { id: string } };

  // Early on 1 October in Berlin: July, August and September are over.
  await depreciate(orgId, new Date("2026-09-30T22:30:00Z"));

  const entries = await db
    .select({
      source: schema.journalEntries.source,
      postedAt: schema.journalEntries.postedAt,
    })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        like(schema.journalEntries.source, `depreciation:${asset.id}:%`),
      ),
    );
  expect(
    entries.map((e) => [e.source, e.postedAt.toISOString().slice(0, 10)]),
  ).toEqual([[`depreciation:${asset.id}:2026-09`, "2026-09-30"]]);
});

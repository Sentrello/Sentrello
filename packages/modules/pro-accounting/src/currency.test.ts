import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";

/**
 * More than one currency, without the books becoming unreadable.
 *
 * Had no test of its own anywhere in the repository before this move — the
 * arithmetic underneath (`rateOn`, `toBaseCents`) is pinned in
 * `@sentrello/db`'s own tests, but nothing exercised these three routes: set
 * the base currency, refuse to change it once entries exist, and record a
 * rate for a day.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const app = createModuleApp();

let headers: Headers;
let orgId: string;
let cash = "";

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });
const put = (path: string, body: unknown) =>
  req(path, { method: "PUT", body: JSON.stringify(body) });

beforeAll(async () => {
  registerForTest(proAccounting, app);

  const signUp = await signUpAsOwner({
    email: `currency-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Currency ${suffix}`, slug: `currency-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [made] = await db
    .insert(schema.accounts)
    .values({
      organizationId: orgId,
      code: "1000",
      name: "Cash",
      type: "asset",
    })
    .returning();
  if (!made) throw new Error("could not create the cash account");
  cash = made.id;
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
    schema.exchangeRates,
    schema.accounts,
    schema.securityEvents,
  ]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a new organization keeps its books in USD until told otherwise", async () => {
  const res = await req("/api/accounting/currencies");
  const body = (await res.json()) as { baseCurrency: string; rates: unknown[] };
  expect(body.baseCurrency).toBe("USD");
  expect(body.rates).toEqual([]);
});

test("recording a rate for a day", async () => {
  const res = await post("/api/accounting/currencies", {
    code: "GBP",
    rateMicro: 1_270_000,
    asOf: "2026-08-01T00:00:00Z",
  });
  expect(res.status).toBe(201);
  const { rate } = (await res.json()) as { rate: { code: string } };
  expect(rate.code).toBe("GBP");

  const list = await req("/api/accounting/currencies");
  const { rates } = (await list.json()) as { rates: { code: string }[] };
  expect(rates.some((r) => r.code === "GBP")).toBe(true);
});

test("the currency the books are kept in is always 1, and cannot be given a rate", async () => {
  const res = await post("/api/accounting/currencies", {
    code: "USD",
    rateMicro: 1_000_000,
  });
  expect(res.status).toBe(400);
});

test("a rate needs a whole number of millionths", async () => {
  const res = await post("/api/accounting/currencies", {
    code: "EUR",
    rateMicro: 1.5,
  });
  expect(res.status).toBe(400);
});

test("the base currency can move while the books are empty", async () => {
  const res = await put("/api/accounting/currencies/base", { code: "GBP" });
  expect(res.status).toBe(200);
  expect(((await res.json()) as { baseCurrency: string }).baseCurrency).toBe(
    "GBP",
  );

  // Put back, so the entry posted below is the first the books have seen.
  await put("/api/accounting/currencies/base", { code: "USD" });
});

test("once an entry is posted, the base currency is refused rather than restated", async () => {
  const posted = await app.request("http://localhost/api/journal/entries", {
    method: "POST",
    headers,
    body: JSON.stringify({
      memo: "Opening balance",
      lines: [
        { accountId: cash, debitCents: 1_000 },
        { accountId: cash, creditCents: 1_000 },
      ],
    }),
  });
  expect(posted.status).toBe(201);

  const res = await put("/api/accounting/currencies/base", { code: "GBP" });
  expect(res.status).toBe(409);
  expect(await res.text()).toContain("restate");

  const still = await req("/api/accounting/currencies");
  expect(((await still.json()) as { baseCurrency: string }).baseCurrency).toBe(
    "USD",
  );
});

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import { summarise } from "./customers";
import shopModule from "./index";
import { shopOrders } from "./schema-sales";

/**
 * A shop's customers are derived from its orders rather than kept in a list of
 * their own — the platform already has contacts, and a second list of people
 * is a second place to forget somebody who asked to be forgotten.
 *
 * What has to hold: money counts only once it has arrived, and two strangers
 * are never merged into one customer.
 */

const BASE = "USD";

const order = (
  over: Partial<Parameters<typeof summarise>[1][number]> = {},
) => ({
  email: "dave@example.test",
  customerName: "Dave Nunn",
  contactId: null,
  status: "paid",
  paidCents: 5000,
  currency: "USD",
  rateMicro: null,
  placedAt: new Date("2026-03-01T10:00:00Z"),
  ...over,
});

test("orders sharing an address are one customer", () => {
  const [customer] = summarise(BASE, [
    order(),
    order({ placedAt: new Date("2026-04-01T10:00:00Z"), paidCents: 2500 }),
    order({
      email: "DAVE@Example.Test",
      placedAt: new Date("2026-05-01T10:00:00Z"),
      paidCents: 1000,
    }),
  ]);

  expect(customer?.orders).toBe(3);
  expect(customer?.spentCents).toBe(8500);
  expect(customer?.firstOrderAt).toBe("2026-03-01T10:00:00.000Z");
  expect(customer?.lastOrderAt).toBe("2026-05-01T10:00:00.000Z");
});

test("an order that has not been paid for is not money", () => {
  // A pending order is a basket somebody may never come back to.
  const [customer] = summarise(BASE, [
    order({ status: "pending", paidCents: 0 }),
    order({ status: "paid", paidCents: 4000 }),
  ]);
  expect(customer?.orders).toBe(2);
  expect(customer?.spentCents).toBe(4000);
});

test("a guest order with no address is nobody", () => {
  // Inventing a key would merge strangers into one customer.
  expect(
    summarise(BASE, [order({ email: null }), order({ email: "  " })]),
  ).toEqual([]);
});

test("two people are two customers, biggest spender first", () => {
  const rows = summarise(BASE, [
    order({ email: "small@example.test", paidCents: 100 }),
    order({ email: "big@example.test", paidCents: 90_000 }),
  ]);
  expect(rows.map((r) => r.email)).toEqual([
    "big@example.test",
    "small@example.test",
  ]);
});

test("what was handed back is not what somebody spent", () => {
  const [customer] = summarise(BASE, [
    order({ paidCents: 5000, refundedCents: 5000, status: "refunded" }),
    order({ paidCents: 3000, refundedCents: 1000 }),
  ]);
  expect(customer?.spentCents).toBe(2000);
});

test("the most recent name and contact are the ones shown", () => {
  // People change both, and the newest order is what the business just saw.
  const [customer] = summarise(BASE, [
    order({ customerName: "D. Nunn", contactId: "old" }),
    order({
      customerName: "Dave Nunn-Smith",
      contactId: "new",
      placedAt: new Date("2026-06-01T10:00:00Z"),
    }),
  ]);
  expect(customer?.name).toBe("Dave Nunn-Smith");
  expect(customer?.contactId).toBe("new");
});

// ---------------------------------------------------------------------------
// The endpoint: search, paging, and sorting a derived list rather than a
// table. Sorting is tested alongside the organization filter deliberately,
// the same as orders and warehouse stock — an ordering clause is exactly
// where a scoped query has lost its scope before, and this endpoint's is a
// comparator over an array built from every order in the business, so a
// mistake here reads a stranger's orders rather than merely joining to them.
// ---------------------------------------------------------------------------

const suffix = crypto.randomUUID().slice(0, 8);
const email = `customers-api-${suffix}@example.test`;
const OTHER_ORG = `other-org-${suffix}`;

const app = registerForTest(shopModule);

beforeEach(resetRateLimits);

let orgId: string;
let headers: Headers;

beforeAll(async () => {
  // The other business has to be a real one: since 2026-09-27 every
  // organization_id in this module's tables has a foreign key behind it.
  await makeOrganization(OTHER_ORG);
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Customers API ${suffix}`, slug: `customers-api-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  let orderCount = 0;
  const paid = (
    email: string,
    name: string,
    cents: number,
    placedAt: Date,
    org = orgId,
  ) => ({
    organizationId: org,
    number: `C-${suffix}-${orderCount++}`,
    token: crypto.randomUUID(),
    email,
    customerName: name,
    currency: "USD",
    subtotalCents: cents,
    totalCents: cents,
    paidCents: cents,
    status: "paid" as const,
    placedAt,
  });

  /*
   * Twelve customers with distinct, deliberately scrambled totals — scrambled
   * both in rank and in insertion order, so a test reading them back sorted
   * cannot pass by accident of the order they went in. There are enough of
   * them to fill a page at the endpoint's own minimum page size (10) and
   * leave a genuine second page, rather than a page two that is empty by
   * construction. Cara buys twice, so paging still has to prove the
   * aggregation ran before the page was cut, not just that the rows exist.
   */
  const spends: [string, string, number][] = [
    ["amy@example.test", "Amy A", 1200],
    ["bob@example.test", "Bob B", 500],
    ["cara@example.test", "Cara C", 500], // + 400 below = 900
    ["dan@example.test", "Dan D", 300],
    ["eve@example.test", "Eve E", 1100],
    ["fay@example.test", "Fay F", 1000],
    ["gus@example.test", "Gus G", 800],
    ["hal@example.test", "Hal H", 700],
    ["ivy@example.test", "Ivy I", 600],
    ["jon@example.test", "Jon J", 400],
    ["kim@example.test", "Kim K", 200],
    ["leo@example.test", "Leo L", 100],
  ];
  await db
    .insert(shopOrders)
    .values(
      spends.map(([addr, name, cents], i) =>
        paid(addr, name, cents, new Date(2026, 0, 1 + ((i * 3) % 12))),
      ),
    );
  await db
    .insert(shopOrders)
    .values(
      paid(
        "cara@example.test",
        "Cara C",
        400,
        new Date("2026-02-01T00:00:00Z"),
      ),
    );

  // Another business's customer, worth more than anybody above — if the
  // aggregation or the sort ever widens past the organization filter, this
  // is the row that would show up first.
  await db
    .insert(shopOrders)
    .values(
      paid(
        "zack@example.test",
        "Not yours",
        99_000,
        new Date("2026-01-06T00:00:00Z"),
        OTHER_ORG,
      ),
    );
});

afterAll(async () => {
  await dropOrganization(OTHER_ORG);
  await db.delete(shopOrders).where(eq(shopOrders.organizationId, orgId));
  await db.delete(shopOrders).where(eq(shopOrders.organizationId, OTHER_ORG));

  const { schema } = await import("@sentrello/db");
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

// Biggest spender first, by construction: amy (1200), eve (1100), fay (1000),
// cara (500 + 400 = 900), gus (800), hal (700), ivy (600), bob (500), jon
// (400), dan (300), kim (200), leo (100).
const RANKED = [
  "amy@example.test",
  "eve@example.test",
  "fay@example.test",
  "cara@example.test",
  "gus@example.test",
  "hal@example.test",
  "ivy@example.test",
  "bob@example.test",
  "jon@example.test",
  "dan@example.test",
  "kim@example.test",
  "leo@example.test",
];

test("customers come back shaped for the list machinery", async () => {
  const res = await app.request("http://localhost/api/shop/customers", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    customers: unknown[];
    total: number;
    page: number;
    perPage: number;
  };
  expect(body.total).toBe(12);
  expect(Array.isArray(body.customers)).toBe(true);
  expect(body.page).toBe(1);
});

test("with no parameters, it is exactly the old default: biggest spender first", async () => {
  const res = await app.request("http://localhost/api/shop/customers", {
    headers,
  });
  const body = (await res.json()) as { customers: { email: string }[] };
  // The default page size (50) comfortably holds all twelve, so this is a
  // direct check of the old, parameter-less behaviour.
  expect(body.customers.map((c) => c.email)).toEqual(RANKED);
});

test("paging is honoured, and page two continues the ranking rather than re-ranking a subset", async () => {
  const first = await app.request(
    "http://localhost/api/shop/customers?perPage=10&page=1",
    { headers },
  );
  const firstBody = (await first.json()) as { customers: { email: string }[] };
  expect(firstBody.customers.map((c) => c.email)).toEqual(RANKED.slice(0, 10));

  const second = await app.request(
    "http://localhost/api/shop/customers?perPage=10&page=2",
    { headers },
  );
  const secondBody = (await second.json()) as {
    customers: { email: string }[];
    total: number;
  };
  // If paging happened before aggregating, this page would be re-ranked from
  // whichever raw order rows landed on it rather than continuing the ranking
  // of every customer in the business — kim and leo would not necessarily
  // come out in this order, or at all, or even be the two customers left.
  expect(secondBody.customers.map((c) => c.email)).toEqual(RANKED.slice(10));
  expect(secondBody.total).toBe(12);
});

test("q matches a customer's name", async () => {
  const res = await app.request("http://localhost/api/shop/customers?q=Cara", {
    headers,
  });
  const body = (await res.json()) as { customers: { email: string }[] };
  expect(body.customers.map((c) => c.email)).toEqual(["cara@example.test"]);
});

test("q matches a customer's email", async () => {
  const res = await app.request(
    "http://localhost/api/shop/customers?q=leo@example.test",
    { headers },
  );
  const body = (await res.json()) as { customers: { email: string }[] };
  expect(body.customers.map((c) => c.email)).toEqual(["leo@example.test"]);
});

test("sorting by spend ascending reverses the default", async () => {
  const res = await app.request(
    "http://localhost/api/shop/customers?sort=spentCents&order=asc&perPage=100",
    { headers },
  );
  const body = (await res.json()) as { customers: { email: string }[] };
  expect(body.customers.map((c) => c.email)).toEqual([...RANKED].reverse());
});

test("a prototype property is not a sort field either", async () => {
  // `{}["constructor"]` is `Object`, not undefined — a `??` fallback never
  // sees it. This has to fall back to the default ordering exactly like an
  // unknown field does, not hand a function to the comparator.
  const res = await app.request(
    "http://localhost/api/shop/customers?sort=constructor&perPage=100",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { customers: { email: string }[] };
  expect(body.customers.map((c) => c.email)).toEqual(RANKED);
});

test("another business's customer never appears, in any listing, search or page", async () => {
  const checks: [string, number][] = [
    ["http://localhost/api/shop/customers", 12],
    ["http://localhost/api/shop/customers?perPage=100&page=1", 12],
    ["http://localhost/api/shop/customers?sort=spentCents&order=asc", 12],
    // Searching for the other business's own customer, or the name it typed
    // in, must not be how it turns up here.
    ["http://localhost/api/shop/customers?q=zack", 0],
    ["http://localhost/api/shop/customers?q=Not", 0],
  ];
  for (const [url, total] of checks) {
    const res = await app.request(url, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      customers: { email: string }[];
      total: number;
    };
    expect(body.total).toBe(total);
    expect(body.customers.some((c) => c.email === "zack@example.test")).toBe(
      false,
    );
  }
});

/*
 * The list is grouped in the database now, and `summarise` still builds the
 * one-customer page. The two must agree on every awkward order: an address in
 * another case with spaces round it, a refund, a foreign rate, an order not
 * yet paid, and a latest order with no name on it.
 */
test("the grouped list says what summarise says, order for order", async () => {
  const at = (day: number) => new Date(Date.UTC(2026, 2, day));
  const order = (
    email: string | null,
    customerName: string | null,
    paidCents: number,
    placedAt: Date,
    extra: Partial<typeof shopOrders.$inferInsert> = {},
  ) => ({
    organizationId: orgId,
    number: `S-${suffix}-${crypto.randomUUID()}`,
    token: crypto.randomUUID(),
    email,
    customerName,
    currency: "USD",
    subtotalCents: paidCents,
    totalCents: paidCents,
    paidCents,
    status: "paid" as const,
    placedAt,
    ...extra,
  });
  await db.insert(shopOrders).values([
    order("Mia@Example.test ", "Mia Old", 1001, at(1)),
    order("mia@example.test", "Mia New", 2003, at(3), {
      refundedCents: 500,
      currency: "EUR",
      rateMicro: 1_085_500,
    }),
    order("mia@example.test", null, 999, at(4), { status: "pending" }),
    order(null, "Nobody", 5000, at(2)),
    order("  ", "Blank", 5000, at(2)),
  ]);

  const res = await app.request(
    "http://localhost/api/shop/customers?perPage=100",
    { headers },
  );
  const body = (await res.json()) as {
    customers: Record<string, unknown>[];
    total: number;
  };
  const orders = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.organizationId, orgId));
  const expected = summarise("USD", orders);
  expect(body.total).toBe(expected.length);
  const pick = (c: Record<string, unknown>) => ({
    email: c.email,
    name: c.name,
    orders: c.orders,
    spentCents: c.spentCents,
    firstOrderAt: c.firstOrderAt,
    lastOrderAt: c.lastOrderAt,
  });
  expect(body.customers.map(pick)).toEqual(
    expected.map((c) => pick(c as unknown as Record<string, unknown>)),
  );
  const mia = body.customers.find((c) => c.email === "mia@example.test");
  expect(mia).toMatchObject({ orders: 3, name: "Mia New" });
});

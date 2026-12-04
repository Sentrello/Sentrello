import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import shopModule from "./index";
import { shopOrders } from "./schema-sales";

/**
 * The business's own list of its orders: search, filter, and now sort.
 *
 * Sorting is tested alongside the organization filter deliberately, rather
 * than each on its own — an ordering clause is exactly where a scoped query
 * has lost its scope before.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `orders-api-${suffix}@example.test`;

const app = registerForTest(shopModule);

beforeEach(resetRateLimits);

let orgId: string;
let headers: Headers;

const OTHER_ORG = `other-org-${suffix}`;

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
    body: { name: `Orders API ${suffix}`, slug: `orders-api-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Three orders, deliberately out of every order sorting would produce, so
  // a test that reads them back sorted cannot pass by accident of insertion
  // order.
  await db.insert(shopOrders).values([
    {
      organizationId: orgId,
      number: `A-${suffix}-1`,
      token: crypto.randomUUID(),
      customerName: "Bea",
      currency: "USD",
      subtotalCents: 2_000,
      totalCents: 2_000,
      status: "paid",
      placedAt: new Date("2026-01-01T00:00:00Z"),
    },
    {
      organizationId: orgId,
      number: `A-${suffix}-2`,
      token: crypto.randomUUID(),
      customerName: "Amy",
      currency: "USD",
      subtotalCents: 5_000,
      totalCents: 5_000,
      status: "pending",
      placedAt: new Date("2026-01-03T00:00:00Z"),
    },
    {
      organizationId: orgId,
      number: `A-${suffix}-3`,
      token: crypto.randomUUID(),
      customerName: "Cid",
      currency: "USD",
      subtotalCents: 1_000,
      totalCents: 1_000,
      status: "cancelled",
      placedAt: new Date("2026-01-02T00:00:00Z"),
    },
  ]);

  // Another business's order, worth more than anything above — if sorting
  // ever widens the query past its organization filter, this is the row
  // that would show up first.
  await db.insert(shopOrders).values({
    organizationId: OTHER_ORG,
    number: `B-${suffix}-1`,
    token: crypto.randomUUID(),
    customerName: "Not yours",
    currency: "USD",
    subtotalCents: 99_000,
    totalCents: 99_000,
    status: "paid",
    placedAt: new Date("2026-01-04T00:00:00Z"),
  });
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

async function belongsToThisOrg(id: string): Promise<boolean> {
  const [order] = await db
    .select({ organizationId: shopOrders.organizationId })
    .from(shopOrders)
    .where(eq(shopOrders.id, id))
    .limit(1);
  return order?.organizationId === orgId;
}

test("orders can be sorted by what they are worth", async () => {
  const res = await app.request(
    "http://localhost/api/shop/orders?sort=totalCents&order=desc",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { orders: { totalCents: number }[] };
  const totals = body.orders.map((o) => o.totalCents);
  expect(totals).toEqual([...totals].sort((a, b) => b - a));
});

test("an unknown sort field is refused rather than interpolated", async () => {
  const res = await app.request(
    "http://localhost/api/shop/orders?sort=totalCents;drop%20table",
    { headers },
  );
  // Either a 400 or a fall back to the default order — never the string in SQL.
  expect([200, 400]).toContain(res.status);
  if (res.status === 200) {
    const body = (await res.json()) as { orders: { placedAt: string }[] };
    const dates = body.orders.map((o) => o.placedAt);
    expect(dates).toEqual([...dates].sort().reverse());
  }
});

test("a prototype property is not a sort field either", async () => {
  // `{}["constructor"]` is `Object`, not undefined — a `??` fallback never
  // sees it. This has to fall back to the default ordering exactly like an
  // unknown field does, not hand a function to the query builder.
  const res = await app.request(
    "http://localhost/api/shop/orders?sort=constructor",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { orders: { placedAt: string }[] };
  const dates = body.orders
    .map((o) => o.placedAt)
    .filter((d) => new Date(d).getUTCFullYear() === 2026);
  expect(dates).toEqual([...dates].sort().reverse());
});

test("sorting does not widen the list beyond this business", async () => {
  const res = await app.request(
    "http://localhost/api/shop/orders?sort=totalCents&order=desc&perPage=100",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { orders: { id: string }[] };
  expect(body.orders.length).toBeGreaterThan(0);
  for (const order of body.orders) {
    expect(await belongsToThisOrg(order.id)).toBe(true);
  }
});

test("orders can be sorted by customer name", async () => {
  const res = await app.request(
    "http://localhost/api/shop/orders?sort=customerName&order=asc",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { orders: { customerName: string }[] };
  const names = body.orders.map((o) => o.customerName);
  expect(names).toEqual([...names].sort());
});

/**
 * A day in the range is the business's day.
 *
 * Read as midnight to 23:59:59.999 UTC, the 2nd of January for a shop in New
 * York ran from seven in the evening of the 1st to seven in the evening of the
 * 2nd: the order placed that evening was missing, and one from the evening
 * before stood in for it.
 */
test("a range of days is read where the business is", async () => {
  const { schema } = await import("@sentrello/db");
  await db
    .update(schema.organizations)
    .set({ timezone: "America/New_York" })
    .where(eq(schema.organizations.id, orgId));
  try {
    const res = await app.request(
      "http://localhost/api/shop/orders?from=2026-01-02&to=2026-01-02",
      { headers },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { orders: { number: string }[] };
    expect(body.orders.map((o) => o.number)).toEqual([`A-${suffix}-2`]);
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
  }
});

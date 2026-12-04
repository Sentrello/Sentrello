import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import { asTotal } from "./helpers";
import shopModule from "./index";
import { shopOrderLines, shopOrders } from "./schema-sales";
import { shopDashboard, shopFigures } from "./summary";

/**
 * The business that succeeds and breaks.
 *
 * Every figure across the top of a list is a `sum()` over the whole filtered
 * set, and they were cast to a 32-bit integer. Money is integer cents, so that
 * runs out at 2,147,483,647 — **$21,474,836.47 of lifetime trading** — and
 * past it Postgres does not return a large number or a slow one. It refuses:
 * `integer out of range`. The orders list and the shop's dashboard return a
 * hard 500 and never recover, because the total is of everything the business
 * has ever sold and that only goes up.
 *
 * Nothing caught it because every fixture in this repository trades in coffees.
 * So this one trades in millions, and asserts the **right** total rather than
 * merely the absence of a crash — a sum that has quietly become a float is the
 * same bug wearing better clothes.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `big-${suffix}@example.test`;
const app = registerForTest(shopModule);

let orgId: string;
let headers: Headers;

/** Four sales of $12,500,000 — $50M, comfortably past the 32-bit ceiling. */
const SALE_CENTS = 1_250_000_000;
const SALES = 4;
const LIFETIME = SALE_CENTS * SALES;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Big ${suffix}`, slug: `big-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Written straight in: the point is the size of the figures, not the route
  // that made them, and a business cannot be made to trade fifty million
  // dollars through a checkout inside a test.
  await db.insert(shopOrders).values(
    Array.from({ length: SALES }, (_, i) => ({
      organizationId: orgId,
      number: `B-${suffix}-${i}`,
      token: crypto.randomUUID().replace(/-/g, ""),
      status: "paid",
      email: "buyer@example.test",
      currency: "USD",
      subtotalCents: SALE_CENTS,
      totalCents: SALE_CENTS,
      paidCents: SALE_CENTS,
      testMode: false,
      placedAt: new Date(),
    })),
  );
});

afterAll(async () => {
  await db.delete(shopOrders).where(eq(shopOrders.organizationId, orgId));
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [user] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (user) {
    await db.delete(schema.session).where(eq(schema.session.userId, user.id));
    await db.delete(schema.account).where(eq(schema.account.userId, user.id));
    await db.delete(schema.user).where(eq(schema.user.id, user.id));
  }
});

test("the orders list still opens on a shop that has taken fifty million", async () => {
  const res = await app.request("http://localhost/api/shop/orders", {
    headers,
  });
  expect(res.status).toBe(200);

  const body = (await res.json()) as {
    totals: { paidCount: number; paidCents: number };
  };
  // The figure, not just the absence of a 500: it is the number a business
  // reads to its accountant.
  expect(body.totals.paidCents).toBe(LIFETIME);
  expect(body.totals.paidCount).toBe(SALES);
  // And it arrived as a number, not as the string the driver hands back for a
  // 64-bit column — "5000000000" renders on a screen and then concatenates.
  expect(typeof body.totals.paidCents).toBe("number");
});

test("the dashboard's takings are the same number the list gives", async () => {
  const figures = await shopFigures(orgId);
  const sold = figures.find((f) => f.label === "Sold this month");
  expect(sold?.value).toBe(LIFETIME);
  expect(typeof sold?.value).toBe("number");

  const dashboard = await shopDashboard(orgId);
  const month = dashboard.months.at(-1);
  expect(month?.soldCents).toBe(LIFETIME);
  expect(typeof month?.soldCents).toBe("number");
});

test("a total too large to hold exactly is refused, not rounded", () => {
  // The driver hands a bigint back as a string precisely so this case is
  // visible. 2^53 cents is ninety trillion dollars: nothing in these markets
  // reaches it, and if something ever does, the wrong answer must not be the
  // quiet one.
  expect(asTotal("9007199254740991")).toBe(9_007_199_254_740_991);
  expect(asTotal(null)).toBe(0);
  expect(() => asTotal("9007199254740993")).toThrow(
    "a total too large to report exactly",
  );
});

test("an order in another currency is counted in the business's own", async () => {
  /*
   * The list summed each order in whatever it was paid in, so a euro sale
   * added its euros to the dollars while the dashboard converted them. Last
   * in the file because it changes the shop the tests above measure.
   */
  await db.insert(shopOrders).values({
    organizationId: orgId,
    number: `B-${suffix}-eur`,
    token: crypto.randomUUID().replace(/-/g, ""),
    status: "paid",
    email: "buyer@example.test",
    currency: "EUR",
    subtotalCents: 10_000,
    totalCents: 10_000,
    paidCents: 10_000,
    rateMicro: 1_100_000,
    testMode: false,
    placedAt: new Date(),
  });

  const res = await app.request("http://localhost/api/shop/orders", {
    headers,
  });
  const body = (await res.json()) as { totals: { paidCents: number } };
  expect(body.totals.paidCents).toBe(LIFETIME + 11_000);

  const dashboard = await shopDashboard(orgId);
  expect(dashboard.months.at(-1)?.soldCents).toBe(LIFETIME + 11_000);
});

test("a best seller sold in two currencies is ranked in the business's own", async () => {
  /*
   * The best sellers summed each line's price in whatever its order was paid
   * in, so a euro line was added to a dollar one as dollars.
   */
  const name = `Lamp ${suffix}`;
  const [usd, eur] = await db
    .insert(shopOrders)
    .values(
      (["USD", "EUR"] as const).map((currency) => ({
        organizationId: orgId,
        number: `B-${suffix}-lamp-${currency}`,
        token: crypto.randomUUID().replace(/-/g, ""),
        status: "paid",
        email: "buyer@example.test",
        currency,
        subtotalCents: 1_000_000_000,
        totalCents: 1_000_000_000,
        paidCents: 1_000_000_000,
        rateMicro: currency === "EUR" ? 1_100_000 : null,
        testMode: false,
        placedAt: new Date(),
      })),
    )
    .returning();
  if (!usd || !eur) throw new Error("no orders");
  await db.insert(shopOrderLines).values(
    [usd, eur].map((order) => ({
      orderId: order.id,
      name,
      quantity: 1,
      unitPriceCents: 1_000_000_000,
    })),
  );

  const dashboard = await shopDashboard(orgId);
  const lamp = dashboard.best.find((line) => line.name === name);
  expect(lamp?.soldCents).toBe(1_000_000_000 + 1_100_000_000);
  expect(dashboard.waiting.find((o) => o.id === eur.id)?.currency).toBe("EUR");
});

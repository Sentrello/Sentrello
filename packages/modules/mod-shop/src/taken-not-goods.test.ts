import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";
import { shopOrders } from "./schema-sales";
import { shopDashboard, shopFigures } from "./summary";

/**
 * Takings are what was taken.
 *
 * A till sale with money off records the goods at their price and the discount
 * beside them, so the order said 25.86 on a sale that took 23.27. The dashboard
 * and the orders list both summed the order's total, and so counted every
 * discount given at a counter as money received.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `taken-${suffix}@example.test`;
const app = registerForTest(shopModule);
let orgId: string;
let headers: Headers;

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
    body: { name: `Taken ${suffix}`, slug: `taken-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const order = (
    n: number,
    totalCents: number,
    paidCents: number,
    refundedCents = 0,
  ) => ({
    organizationId: orgId,
    number: `T-${suffix}-${n}`,
    token: crypto.randomUUID().replace(/-/g, ""),
    status: "paid",
    email: "buyer@example.test",
    currency: "USD",
    subtotalCents: totalCents,
    totalCents,
    paidCents,
    refundedCents,
    testMode: false,
    placedAt: new Date(),
  });
  // A till sale with 2.59 off; an order whose payment was never recorded
  // separately, which counts at its total; and one with 4.00 of 10.00 back.
  await db
    .insert(shopOrders)
    .values([
      order(1, 2586, 2327),
      order(2, 1000, 0),
      order(3, 1000, 1000, 400),
    ]);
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

test("takings are what was taken and kept, everywhere", async () => {
  const res = await app.request("http://localhost/api/shop/orders", {
    headers,
  });
  const body = (await res.json()) as { totals: { paidCents: number } };
  expect(body.totals.paidCents).toBe(3927);

  const sold = (await shopFigures(orgId)).find(
    (f) => f.label === "Sold this month",
  );
  expect(sold?.value).toBe(3927);
  expect((await shopDashboard(orgId)).months.at(-1)?.soldCents).toBe(3927);
});

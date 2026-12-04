import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";
import { eraseShopData, shopDataFor } from "./privacy";
import { shopCustomerSessions, shopCustomers } from "./schema";
import { shopOrders } from "./schema-sales";

/**
 * A shop account is a credential, and an erasure has to take it.
 *
 * The shop's own answer to "what do you hold about me" covered orders and
 * abandoned baskets, which is most of what a shop holds and not all of it. An
 * account is neither: it carries an email, a name, a password hash and when
 * they last signed in. So a subject access request told somebody about their
 * orders and said nothing about the login they use every month, and the erasure
 * left the account standing — a person who had asked to be forgotten could
 * still sign in afterwards, with a credential still on file.
 *
 * Found by asking which tables hold a column that *is* somebody and which of
 * them no module claims. Nothing joins to this one: no order points at it, only
 * its own sessions do.
 */
registerForTest(shopModule);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
});

const orgIds = new Set<string>();
let counter = 0;

async function track(id = crypto.randomUUID()): Promise<string> {
  await makeOrganization(id);
  orgIds.add(id);
  return id;
}

afterAll(async () => {
  await dropOrganization(...orgIds);
});

async function makeAccount(organizationId: string, email: string) {
  const [row] = await db
    .insert(shopCustomers)
    .values({
      organizationId,
      email,
      passwordHash: "argon2-whatever",
      name: "Someone Who Asked",
    })
    .returning();
  if (!row) throw new Error("shop customer insert returned no row");
  await db.insert(shopCustomerSessions).values({
    customerId: row.id,
    tokenHash: crypto.randomUUID(),
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return row;
}

test("a subject access request discloses the account, never the hash", async () => {
  const orgId = await track();
  await makeAccount(orgId, "buyer@example.test");

  const held = await shopDataFor(orgId, "buyer@example.test");
  expect(held.account?.email).toBe("buyer@example.test");
  expect(held.account?.name).toBe("Someone Who Asked");
  // That a password is set is the disclosable fact. The value is not something
  // to hand anybody, including its owner.
  expect(JSON.stringify(held.account)).not.toContain("argon2");
});

/** Matched the way everything else here is: folded, because nobody lowercases. */
test("the address is matched however they typed it", async () => {
  const orgId = await track();
  await makeAccount(orgId, "Mixed.Case@Example.test");

  const held = await shopDataFor(orgId, "mixed.case@example.test");
  expect(held.account).not.toBeNull();
});

test("erasing somebody takes the account and its sessions", async () => {
  const orgId = await track();
  const account = await makeAccount(orgId, "forget@example.test");

  // An order too, so the one that must survive is seen to survive.
  await db.insert(shopOrders).values({
    organizationId: orgId,
    number: `E-${(counter++).toString().padStart(4, "0")}`,
    token: crypto.randomUUID(),
    currency: "USD",
    subtotalCents: 1000,
    totalCents: 1000,
    status: "paid",
    email: "forget@example.test",
    customerName: "Someone Who Asked",
  });

  const done = await eraseShopData(orgId, "forget@example.test");
  expect(done.accountRemoved).toBe(true);
  expect(done.erased).toBe(1);

  const left = await db
    .select({ id: shopCustomers.id })
    .from(shopCustomers)
    .where(eq(shopCustomers.id, account.id));
  expect(left.length).toBe(0);

  // The cascade is what makes this take effect now rather than when a cookie
  // happens to expire.
  const sessions = await db
    .select({ id: shopCustomerSessions.id })
    .from(shopCustomerSessions)
    .where(eq(shopCustomerSessions.customerId, account.id));
  expect(sessions.length).toBe(0);

  // And the sale is still there, with nobody's name on it.
  const orders = await db
    .select({ email: shopOrders.email, customerName: shopOrders.customerName })
    .from(shopOrders)
    .where(eq(shopOrders.organizationId, orgId));
  expect(orders.length).toBe(1);
  expect(orders[0]?.email).not.toBe("forget@example.test");
  expect(orders[0]?.customerName).not.toBe("Someone Who Asked");
});

/** A business with no account for that address is not told one was removed. */
test("no account means nothing is claimed to have been removed", async () => {
  const orgId = await track();
  const done = await eraseShopData(orgId, "nobody@example.test");
  expect(done.accountRemoved).toBe(false);
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema, watchQueries } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import { ordersFor } from "./customer-self-service";
import shopModule from "./index";
import { linkContact } from "./orders";
import { crmContactFor, shopDataFor } from "./privacy";
import { shopCustomers } from "./schema";
import { shopCheckouts, shopOrders } from "./schema-sales";

/**
 * Whose address is this?
 *
 * The shop asks it in four places — linking a buyer to a contact, signing a
 * customer up, answering a subject access request, and showing somebody their
 * own order history — and every one of them used to read the primary column
 * and nothing else, with `=` rather than a fold. So a customer with a work
 * address and a personal one was two contacts, and merging them made a year of
 * orders stop appearing, because the merge turns one primary into a secondary.
 */

registerForTest(shopModule);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
});

let counter = 0;
const token = () => `tok-${crypto.randomUUID()}`;
const number = () => `M-${(counter++).toString().padStart(4, "0")}`;

const orgIds = new Set<string>();

/**
 * A real, empty organization for one test.
 *
 * A bare random id did until 2026-09-27, when `shop.orders` and the tables
 * beside it gained a foreign key to `organizations`. An id nobody owns is the
 * orphan that constraint exists to make impossible.
 */
async function track(id = crypto.randomUUID()): Promise<string> {
  await makeOrganization(id);
  orgIds.add(id);
  return id;
}

// One call: the organization owns every row this suite writes.
afterAll(async () => {
  await dropOrganization(...orgIds);
});

async function makeOrder(
  organizationId: string,
  over: Partial<typeof shopOrders.$inferInsert> = {},
) {
  const [row] = await db
    .insert(shopOrders)
    .values({
      organizationId,
      number: number(),
      token: token(),
      currency: "USD",
      subtotalCents: 1000,
      totalCents: 1000,
      status: "paid",
      ...over,
    })
    .returning();
  if (!row) throw new Error("order insert returned no row");
  return row;
}

/**
 * A contact as a merge leaves it: the kept row, carrying the folded-in row's
 * address as a labelled extra. That is exactly what the CRM's merge writes,
 * and it is the shape every one of these reads used to miss.
 */
async function makeMerged(
  organizationId: string,
  primary: string,
  secondary: string,
) {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      organizationId,
      name: "Two Addresses",
      email: primary,
      emails: [{ label: "merged", value: secondary }],
      kind: "person",
    })
    .returning();
  if (!row) throw new Error("contact insert returned no row");
  return row;
}

test("an order from a merged-away address reaches the contact that kept it", async () => {
  const org = await track();
  const kept = await makeMerged(
    org,
    `kept-${org}@example.test`,
    `folded-${org}@example.test`,
  );

  const order = await makeOrder(org, { email: `folded-${org}@example.test` });
  expect(await linkContact(order)).toBe(kept.id);

  // And no second contact was minted beside the one that already held it.
  const rows = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, org));
  expect(rows.length).toBe(1);
});

test("an address typed with capitals is the same address", async () => {
  const org = await track();
  const kept = await makeMerged(
    org,
    `shouty-${org}@example.test`,
    `other-${org}@example.test`,
  );

  // Nothing lowercases what a buyer types at checkout, so this is the case the
  // column actually holds.
  const order = await makeOrder(org, { email: `Shouty-${org}@Example.Test` });
  expect(await linkContact(order)).toBe(kept.id);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, org));
  expect(rows.length).toBe(1);
});

test("a buyer with no contact anywhere gets one, and never another business's", async () => {
  const theirs = await track();
  const ours = await track();
  const shared = `shared-${theirs}@example.test`;
  await makeMerged(theirs, shared, `spare-${theirs}@example.test`);

  const order = await makeOrder(ours, { email: shared });
  const made = await linkContact(order);
  expect(made).toBeTruthy();

  const [row] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, made as string));
  expect(row?.organizationId).toBe(ours);
});

test("a subject access request finds the contact by its second address", async () => {
  const org = await track();
  const kept = await makeMerged(
    org,
    `sar-${org}@example.test`,
    `sar-second-${org}@example.test`,
  );

  const found = await crmContactFor(org, `SAR-Second-${org}@Example.Test`);
  expect(found?.id).toBe(kept.id);

  // Matched nobody is an answer, and a different one from "the CRM blew up".
  expect(await crmContactFor(org, `nobody-${org}@example.test`)).toBeNull();
});

test("a subject access request never reaches another business's contact", async () => {
  const theirs = await track();
  const ours = await track();
  const shared = `crossed-${theirs}@example.test`;
  await makeMerged(theirs, shared, `crossed-second-${theirs}@example.test`);

  expect(await crmContactFor(ours, shared)).toBeNull();
  expect(
    await crmContactFor(ours, `crossed-second-${theirs}@example.test`),
  ).toBeNull();
});

test("gathering somebody's shop data names the address, rather than reading every row", async () => {
  const org = await track();
  const mine = `mine-${org}@example.test`;
  await makeOrder(org, { email: `Mine-${org}@Example.Test` });
  await makeOrder(org, { email: `someone-else-${org}@example.test` });

  const seen: string[] = [];
  watchQueries.onQuery = (q) => seen.push(q);
  let got: Awaited<ReturnType<typeof shopDataFor>>;
  try {
    got = await shopDataFor(org, mine);
  } finally {
    watchQueries.onQuery = undefined;
  }

  expect(got.orders.length).toBe(1);

  /*
   * The point of this file that a result cannot show. Both of these used to
   * select every order and every basket the business had ever taken and filter
   * the arrays in JavaScript, which returns the right answer and gets slower
   * every day the shop trades.
   */
  const reads = seen.filter(
    (q) =>
      q.includes('from "shop"."orders"') ||
      q.includes('from "shop"."checkouts"'),
  );
  expect(reads.length).toBe(2);
  // The fold is the tell: a read that names the address has one, and the read
  // that took the whole table had nothing in its `where` but the business.
  for (const q of reads) expect(q).toContain("lower(");
});

test("a customer sees the order they placed before capitals mattered", async () => {
  const org = await track();
  const address = `selfserve-${org}@example.test`;
  await makeOrder(org, { email: `SelfServe-${org}@Example.Test` });

  const mine = await ordersFor(org, { contactId: null, email: address });
  expect(mine.map((o) => o.email?.toLowerCase())).toEqual([address]);
});

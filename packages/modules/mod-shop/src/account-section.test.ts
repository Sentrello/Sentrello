import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { ensurePortalToken } from "@sentrello/db/portal";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { allAccountSections, registerForTest } from "@sentrello/module-sdk";
import { backfillShopAccountLinks } from "./account-section";
import shopModule from "./index";
import { accountUrlFor, linkContact } from "./orders";
import { shopCustomers } from "./schema";
import { shopOrders } from "./schema-sales";

/**
 * The Shop's slice of the unified customer account page: who gets shown a
 * Shop section, what it says, where it points, and that a year of orders
 * placed before this shipped still reaches it.
 *
 * `organizationId` here used to be a bare random id rather than a real
 * organization, on the reasoning that neither `contacts` nor `shop.orders`
 * carried a foreign key to it. Both do now, as of 2026-09-27: an id nothing
 * owns is exactly the orphan that change exists to make impossible. The
 * organization is still the thinnest one that will do — no auth, no settings
 * — but it is a row, and deleting it takes this suite's orders, customers,
 * contacts and activities with it.
 */

registerForTest(shopModule);
const section = allAccountSections().find((s) => s.id === "shop-orders");
if (!section) throw new Error("shop-orders section did not register");

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
});

let counter = 0;
const token = () => `tok-${crypto.randomUUID()}`;
const number = () => `S-${(counter++).toString().padStart(4, "0")}`;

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

async function makeContact(organizationId: string, email: string) {
  const [row] = await db
    .insert(schema.contacts)
    .values({ organizationId, name: email, email, kind: "person" })
    .returning();
  if (!row) throw new Error("contact insert returned no row");
  return row;
}

const cleanup: { orgIds: Set<string> } = { orgIds: new Set() };

/** A real, empty organization for one test, remembered so it can be removed. */
async function track(id: string = crypto.randomUUID()): Promise<string> {
  await makeOrganization(id);
  cleanup.orgIds.add(id);
  return id;
}

// One call, four tables fewer to keep in step: since the organization owns
// every row this suite writes, removing it removes them.
afterAll(async () => {
  await dropOrganization(...cleanup.orgIds);
});

test("a customer with orders sees the Shop section, one without does not", async () => {
  const org = await track();
  const withOrders = await makeContact(org, `buyer-${org}@example.test`);
  const without = await makeContact(org, `nobody-${org}@example.test`);
  await makeOrder(org, { contactId: withOrders.id });

  expect(await section.hasAny(org, withOrders.id)).toBe(true);
  expect(await section.hasAny(org, without.id)).toBe(false);
});

test("one business's customer cannot see another's anything", async () => {
  const orgA = await track();
  const orgB = await track();
  const contact = await makeContact(orgA, `cross-${orgA}@example.test`);
  await makeOrder(orgA, { contactId: contact.id });

  // The same contact id, asked of the wrong organization, must find nothing —
  // both must match, not either. `hasAny` is what the host trusts to decide
  // whether `load` is ever called at all; asked directly, `load` still finds
  // no orders under the wrong organization.
  expect(await section.hasAny(orgB, contact.id)).toBe(false);
  const figures = await section.load(orgB, contact.id);
  expect(figures.find((f) => f.label === "Orders")?.value).toBe(0);
  expect(figures.some((f) => f.label === "Total spent")).toBe(false);
});

test("figures count orders and total only what settled", async () => {
  const org = await track();
  const contact = await makeContact(org, `spender-${org}@example.test`);
  await makeOrder(org, {
    contactId: contact.id,
    status: "paid",
    totalCents: 2500,
  });
  await makeOrder(org, {
    contactId: contact.id,
    status: "fulfilled",
    totalCents: 1500,
  });
  // Never paid for, so it counts as an order but not as money spent.
  await makeOrder(org, {
    contactId: contact.id,
    status: "pending",
    totalCents: 999,
  });

  const figures = await section.load(org, contact.id);
  expect(figures.find((f) => f.label === "Orders")?.value).toBe(3);
  expect(figures.find((f) => f.label === "Total spent")?.value).toBe(4000);
});

test("orders in two currencies are totalled apart, never added together", async () => {
  const org = await track();
  const contact = await makeContact(org, `two-${org}@example.test`);
  await makeOrder(org, { contactId: contact.id, totalCents: 2500 });
  await makeOrder(org, {
    contactId: contact.id,
    currency: "EUR",
    totalCents: 1500,
  });

  const money = (await section.load(org, contact.id)).filter(
    (f) => f.kind === "money",
  );
  expect(money.map((f) => [f.label, f.value, f.currency]).sort()).toEqual([
    ["Total spent in EUR", 1500, "EUR"],
    ["Total spent in USD", 2500, "USD"],
  ]);
});

test("href points at the most recent order's own page", async () => {
  const org = await track();
  const contact = await makeContact(org, `linker-${org}@example.test`);
  await makeOrder(org, {
    contactId: contact.id,
    placedAt: new Date("2026-01-01T00:00:00Z"),
  });
  const latest = await makeOrder(org, {
    contactId: contact.id,
    placedAt: new Date("2026-06-01T00:00:00Z"),
  });

  const real = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const href = await section.href?.(org, contact.id);
  process.env.SENTRELLO_BASE_URL = real;

  expect(href).toBe(
    `https://instance.example.test/shop/orders/${latest.token}`,
  );
});

test("linking the same email twice reuses one contact and keeps one token", async () => {
  const org = await track();
  const email = `repeat-${org}@example.test`;
  const first = await makeOrder(org, { email, customerName: "Repeat Buyer" });
  const second = await makeOrder(org, { email, customerName: "Repeat Buyer" });

  const idA = await linkContact(first);
  const idB = await linkContact(second);
  expect(idA).toBe(idB);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, org),
        eq(schema.contacts.email, email),
      ),
    );
  expect(rows.length).toBe(1);
  expect(rows[0]?.portalToken).toBeTruthy();
});

test("backfill links a legacy paid order to an existing contact, without duplicating it", async () => {
  const org = await track();
  const email = `legacy-known-${org}@example.test`;
  const existing = await makeContact(org, email);
  const orphan = await makeOrder(org, {
    email,
    customerName: "Legacy Buyer",
    status: "paid",
    contactId: null,
  });

  const result = await backfillShopAccountLinks();
  expect(result.linked).toBeGreaterThan(0);

  const [updated] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, orphan.id));
  expect(updated?.contactId).toBe(existing.id);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, org),
        eq(schema.contacts.email, email),
      ),
    );
  expect(rows.length).toBe(1);
  expect(rows[0]?.portalToken).toBeTruthy();
});

test("backfill makes a contact for a legacy order that never had one", async () => {
  const org = await track();
  const email = `legacy-new-${org}@example.test`;
  const orphan = await makeOrder(org, {
    email,
    customerName: "New Legacy Buyer",
    status: "fulfilled",
    contactId: null,
  });

  await backfillShopAccountLinks();

  const [updated] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, orphan.id));
  expect(updated?.contactId).toBeTruthy();

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, org),
        eq(schema.contacts.email, email),
      ),
    );
  expect(rows.length).toBe(1);
  expect(rows[0]?.id).toBe(updated?.contactId as string);
  expect(rows[0]?.portalToken).toBeTruthy();

  // Now reachable through the same page the token opens.
  expect(await section.hasAny(org, rows[0]?.id as string)).toBe(true);
});

test("backfill mints a token for a contact already linked before this shipped", async () => {
  const org = await track();
  const contact = await makeContact(org, `already-linked-${org}@example.test`);
  await makeOrder(org, { contactId: contact.id, status: "paid" });
  expect(contact.portalToken).toBeNull();

  const result = await backfillShopAccountLinks();
  expect(result.tokened).toBeGreaterThan(0);

  const [row] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contact.id));
  expect(row?.portalToken).toBeTruthy();
});

test("the section registers exactly once under its id", () => {
  const matches = allAccountSections().filter((s) => s.id === "shop-orders");
  expect(matches.length).toBe(1);
});

test("accountUrlFor points a buyer at their own token, and nobody else's", async () => {
  const org = await track();
  const a = await makeContact(org, `acct-a-${org}@example.test`);
  const b = await makeContact(org, `acct-b-${org}@example.test`);
  await ensurePortalToken(a);
  await ensurePortalToken(b);

  const real = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const urlA = await accountUrlFor(org, a.id);
  const urlB = await accountUrlFor(org, b.id);
  process.env.SENTRELLO_BASE_URL = real;

  const [contactA] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, a.id));
  const [contactB] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, b.id));

  expect(urlA).toBe(
    `https://instance.example.test/account/${contactA?.portalToken}`,
  );
  expect(urlB).toBe(
    `https://instance.example.test/account/${contactB?.portalToken}`,
  );
  expect(urlA).not.toBe(urlB);
});

test("no contactId means no link, not a broken one", async () => {
  const org = await track();
  expect(await accountUrlFor(org, null)).toBeNull();
});

test("a contact under the wrong organization gets no link", async () => {
  const orgA = await track();
  const orgB = await track();
  const contact = await makeContact(orgA, `wrong-org-${orgA}@example.test`);
  expect(await accountUrlFor(orgB, contact.id)).toBeNull();
});

test("a customer is told when they bought, not only how often", async () => {
  /*
   * "Orders: 3" is a fact about a customer the business already knows. The
   * customer is asking something else — did that go through, and how long
   * ago. Asked for by James on 21 September, reading his own demo.
   */
  const org = await track(`shop-dates-${crypto.randomUUID().slice(0, 8)}`);
  const contact = await makeContact(org, "dates@buyer.test");

  const spring = new Date("2026-03-04T10:00:00Z");
  const autumn = new Date("2026-09-19T15:30:00Z");
  for (const placedAt of [spring, autumn]) {
    await db.insert(shopOrders).values({
      organizationId: org,
      contactId: contact.id,
      number: `S-${Math.floor(Math.random() * 9000) + 1000}`,
      token: crypto.randomUUID().replace(/-/g, ""),
      email: "dates@buyer.test",
      status: "paid",
      currency: "USD",
      subtotalCents: 2_000,
      totalCents: 2_000,
      placedAt,
    });
  }

  const figures = await section.load(org, contact.id);
  const by = (label: string) => figures.find((f) => f.label === label)?.value;
  expect(by("Orders")).toBe(2);
  expect(by("Last order")).toBe("Sep 19, 2026");
  expect(by("First order")).toBe("Mar 4, 2026");

  await db.delete(shopOrders).where(eq(shopOrders.organizationId, org));
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.organizationId, org));
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { shopOrders } from "@sentrello/mod-shop/schema-sales";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { lineFires, tickets } from "./schema";

/**
 * The four boxes under Ways you sell, each doing what it says.
 *
 * Ask which table, money first, paying ends it, needs a customer: all four
 * were stored, shown back with a hint, and read by nothing — so a business
 * that ticked "Needs a customer" on Delivery took the money from nobody in
 * particular, and a takeaway could be sent to the kitchen and walked out on.
 * And the price a product has for one way of selling, which is the other half
 * of why a business tells the till how a sale is served at all.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let userId: string;
let headers: Headers;
let productId: string;
let variantId: string;
/** A second product whose catalogue price is the first one's eat-in price. */
let otherProductId: string;
let otherVariantId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const call = (path: string, body?: unknown, method?: string) =>
  app.request(`http://localhost${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

interface Way {
  id: string;
  code: string;
}
async function way(code: string): Promise<Way> {
  const { orderTypes } = await json<{ orderTypes: Way[] }>(
    await call("/api/pos/order-types"),
  );
  const found = orderTypes.find((t) => t.code === code);
  if (!found) throw new Error(`no ${code}`);
  return found;
}

async function open(orderType: string, extra: Record<string, unknown> = {}) {
  const res = await call("/api/pos/tickets", {
    orderType,
    terminalId: "W1",
    ...extra,
  });
  return { res, ticket: (await json<{ ticket: { id: string } }>(res)).ticket };
}

const ring = (ticketId: string, product = productId, variant = variantId) =>
  call(`/api/pos/tickets/${ticketId}/lines`, {
    productId: product,
    variantId: variant,
    quantity: 1,
  });

const pay = (ticketId: string) =>
  call(`/api/pos/tickets/${ticketId}/tender`, {
    method: "card",
  });

interface View {
  ticket: { awaitingClose: boolean; status: string };
  lines: { id: string; unitPriceCents: number; quantity: number }[];
  totals: { subtotalCents: number; taxCents: number; totalCents: number };
}
const view = async (ticketId: string) =>
  json<View>(await call(`/api/pos/tickets/${ticketId}`));

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../../mod-shop/drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_pos",
  );

  const signUp = await signUpAsOwner({
    email: `ways-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Way Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Ways ${suffix}`, slug: `ways-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  /*
   * A shop in the UK quoting gross, at 20%, so the price a way of selling
   * sets has tax inside it — the case where taking it as a net figure would
   * put tax on top of tax.
   */
  await db
    .update(schema.organizations)
    .set({ countryCode: "GB" })
    .where(eq(schema.organizations.id, orgId));
  await call(
    "/api/shop/settings",
    { currency: "GBP", pricesIncludeTax: true },
    "PUT",
  );
  const { taxClass } = await json<{ taxClass: { id: string } }>(
    await call("/api/shop/tax/classes", { name: `Standard ${suffix}` }),
  );
  await call(
    "/api/shop/tax/rates",
    { taxClassId: taxClass.id, country: "GB", ratePpm: 200_000 },
    "PUT",
  );

  for (const [name, priceCents] of [
    ["Flat white", 400],
    ["Espresso", 300],
  ] as const) {
    const made = await json<{
      product: { id: string };
      variant: { id: string };
    }>(
      await call("/api/shop/products", {
        name: `${name} ${suffix}`,
        priceCents,
        taxClassId: taxClass.id,
      }),
    );
    await call(
      `/api/shop/products/${made.product.id}`,
      { status: "published" },
      "PATCH",
    );
    if (name === "Flat white") {
      productId = made.product.id;
      variantId = made.variant.id;
    } else {
      otherProductId = made.product.id;
      otherVariantId = made.variant.id;
    }
  }
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

/**
 * Per-way pricing, through the same arithmetic as the catalogue's.
 *
 * Eat-in flat white at 3.00 against an espresso whose catalogue price is 3.00:
 * the two baskets must be identical to the cent, tax included, or the way
 * price went round the tax path rather than through it.
 */
test("a price for one way of selling is charged, and taxed like any price", async () => {
  const eatIn = await way("eat_in");
  const set = await call(
    "/api/pos/way-prices",
    { variantId, orderTypeId: eatIn.id, priceCents: 300 },
    "PUT",
  );
  expect(set.status).toBe(200);

  const sitting = await open("eat_in");
  expect((await ring(sitting.ticket.id)).status).toBe(200);
  const usual = await open("eat_in");
  await ring(usual.ticket.id, otherProductId, otherVariantId);

  const a = await view(sitting.ticket.id);
  const b = await view(usual.ticket.id);
  expect(a.lines[0]?.unitPriceCents).toBe(300);
  expect(a.totals).toEqual(b.totals);
  // Gross: 3.00 with 0.50 of tax inside it, not 3.60.
  expect(a.totals.totalCents).toBe(300);
  expect(a.totals.taxCents).toBe(50);

  // Another way with no price of its own charges the catalogue's.
  const counter = await open("counter");
  await ring(counter.ticket.id);
  expect((await view(counter.ticket.id)).lines[0]?.unitPriceCents).toBe(400);

  /*
   * And cutting one of two leaves the other at the price it was rung at.
   * Shop's setLine used to write its defaults over a line it was only asked
   * to shorten, so the remaining coffee went back to the catalogue's price —
   * the same fault that dropped a choice's surcharge on a void.
   */
  await ring(sitting.ticket.id);
  const two = await view(sitting.ticket.id);
  expect(two.lines[0]?.quantity).toBe(2);
  await call(`/api/pos/tickets/${sitting.ticket.id}/void`, {
    lineId: two.lines[0]?.id,
    quantity: 1,
    reason: "rang it twice",
  });
  const left = await view(sitting.ticket.id);
  expect(left.lines[0]?.quantity).toBe(1);
  expect(left.lines[0]?.unitPriceCents).toBe(300);

  // Paid at the way's price, and the order says so.
  const paid = await json<{ order: { totalCents: number } }>(
    await pay(sitting.ticket.id),
  );
  expect(paid.order.totalCents).toBe(300);

  // Taken away again: back to the catalogue.
  await call(
    "/api/pos/way-prices",
    { variantId, orderTypeId: eatIn.id, priceCents: null },
    "PUT",
  );
  const later = await open("eat_in");
  await ring(later.ticket.id);
  expect((await view(later.ticket.id)).lines[0]?.unitPriceCents).toBe(400);
});

/** Ask which table: once there is a room, the table comes before the items. */
test("a way that asks which table refuses items until the sale is seated", async () => {
  const { table } = await json<{ table: { id: string } }>(
    await call("/api/pos/tables", { name: `Six ${suffix}`, seats: 4 }),
  );

  const unseated = await open("eat_in");
  const refused = await ring(unseated.ticket.id);
  expect(refused.status).toBe(409);
  expect((await json<{ error: string }>(refused)).error).toMatch(/table/);

  // A counter sale never asks.
  const counter = await open("counter");
  expect((await ring(counter.ticket.id)).status).toBe(200);

  // Seated as it is opened, in the one request a queued sale can carry.
  const seated = await open("eat_in", { tableIds: [table.id] });
  expect(seated.res.status).toBe(201);
  expect((await ring(seated.ticket.id)).status).toBe(200);

  // Or seated afterwards, the way the room does it.
  await call(
    `/api/pos/tickets/${unseated.ticket.id}/tables`,
    { tableIds: [table.id] },
    "PUT",
  );
  expect((await ring(unseated.ticket.id)).status).toBe(200);

  // A table that is not one leaves no ticket behind it.
  const before = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(eq(tickets.organizationId, orgId));
  const wrong = await call("/api/pos/tickets", {
    orderType: "eat_in",
    terminalId: "W1",
    tableIds: ["not-a-table"],
  });
  expect(wrong.status).toBe(404);
  const after = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(eq(tickets.organizationId, orgId));
  expect(after.length).toBe(before.length);

  // Put the room away so the rest of this file sells without one.
  await call(`/api/pos/tables/${table.id}`, { active: false }, "PATCH");
});

/** Money first: a takeaway reaches the kitchen when it is paid, not before. */
test("a money-first sale is not sent to the kitchen until it is paid for", async () => {
  const { ticket } = await open("takeaway");
  await ring(ticket.id);

  const early = await call(`/api/pos/tickets/${ticket.id}/fire`, {});
  expect(early.status).toBe(409);
  expect((await json<{ error: string }>(early)).error).toMatch(/paid/);
  const none = await db
    .select()
    .from(lineFires)
    .where(eq(lineFires.ticketId, ticket.id));
  expect(none).toHaveLength(0);

  expect((await pay(ticket.id)).status).toBe(200);
  const sent = await db
    .select()
    .from(lineFires)
    .where(eq(lineFires.ticketId, ticket.id));
  expect(sent.length).toBeGreaterThan(0);

  // Eaten in is not money first: Send works before the bill.
  const table = await open("eat_in");
  await ring(table.ticket.id);
  expect(
    (await call(`/api/pos/tickets/${table.ticket.id}/fire`, {})).status,
  ).toBe(200);
});

/** Paying ends it, and where it does not, the sale stays until it is ended. */
test("a sale whose payment does not end it waits on the open list until ended", async () => {
  const listed = async (id: string) =>
    (
      await json<{ tickets: { id: string }[] }>(await call("/api/pos/tickets"))
    ).tickets.some((t) => t.id === id);

  // A tab: paid, and still there.
  const tab = await open("tab");
  await ring(tab.ticket.id);
  expect((await pay(tab.ticket.id)).status).toBe(200);
  const paidTab = await view(tab.ticket.id);
  expect(paidTab.ticket.status).toBe("closed");
  expect(paidTab.ticket.awaitingClose).toBe(true);
  expect(await listed(tab.ticket.id)).toBe(true);
  // Nothing more can go on it, and it cannot be paid twice.
  expect((await ring(tab.ticket.id)).status).toBe(400);
  expect((await pay(tab.ticket.id)).status).toBe(409);

  expect((await call(`/api/pos/tickets/${tab.ticket.id}/end`, {})).status).toBe(
    200,
  );
  expect(await listed(tab.ticket.id)).toBe(false);
  expect((await call(`/api/pos/tickets/${tab.ticket.id}/end`, {})).status).toBe(
    409,
  );

  // A counter sale is ended by paying, with nothing to press afterwards.
  const counter = await open("counter");
  await ring(counter.ticket.id);
  await pay(counter.ticket.id);
  expect((await view(counter.ticket.id)).ticket.awaitingClose).toBe(false);
  expect(await listed(counter.ticket.id)).toBe(false);
});

/** Needs a customer: no money until somebody is named, and the order is theirs. */
test("a way that needs a customer refuses the money until there is one", async () => {
  const { ticket } = await open("delivery");
  await ring(ticket.id);

  const refused = await pay(ticket.id);
  expect(refused.status).toBe(409);
  expect((await json<{ error: string }>(refused)).error).toMatch(/customer/);
  // And the refusal took nothing: no order, still open.
  const [still] = await db
    .select()
    .from(tickets)
    .where(eq(tickets.id, ticket.id));
  expect(still?.orderId).toBeNull();
  expect(still?.status).toBe("open");

  const { customer } = await json<{ customer: { id: string } }>(
    await call("/api/pos/customers", {
      name: `Dana ${suffix}`,
      phone: "07700 900123",
    }),
  );
  const found = await json<{ customers: { id: string }[] }>(
    await call(`/api/pos/customers?q=${encodeURIComponent(`Dana ${suffix}`)}`),
  );
  expect(found.customers.map((c) => c.id)).toContain(customer.id);
  // A name, a number and an address, and never the customer's portal login:
  // the token opens their invoices and payments to anyone holding it.
  const { ensurePortalToken } = await import("@sentrello/db/portal");
  const [stored] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, customer.id));
  if (stored) await ensurePortalToken(stored);
  const looked = await (
    await call(`/api/pos/customers?q=${encodeURIComponent(`Dana ${suffix}`)}`)
  ).text();
  expect(looked).not.toContain("portalToken");
  expect(Object.keys(JSON.parse(looked).customers[0]).sort()).toEqual([
    "email",
    "id",
    "name",
    "phone",
  ]);

  // Somebody else's id is not a customer here.
  expect(
    (
      await call(
        `/api/pos/tickets/${ticket.id}/customer`,
        { contactId: crypto.randomUUID() },
        "PUT",
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await call(
        `/api/pos/tickets/${ticket.id}/customer`,
        { contactId: customer.id },
        "PUT",
      )
    ).status,
  ).toBe(200);

  const paid = await json<{ order: { id: string } }>(await pay(ticket.id));
  const [order] = await db
    .select({ contactId: shopOrders.contactId })
    .from(shopOrders)
    .where(eq(shopOrders.id, paid.order.id));
  expect(order?.contactId).toBe(customer.id);

  // A delivery is paid and still out: it waits for the driver.
  expect((await view(ticket.id)).ticket.awaitingClose).toBe(true);
});

test("a way price past what a column keeps is refused by name", async () => {
  // A 32-bit column: past $21,474,836.47 was the database's 500.
  const eatIn = await way("eat_in");
  const res = await call(
    "/api/pos/way-prices",
    { variantId, orderTypeId: eatIn.id, priceCents: 3_000_000_000 },
    "PUT",
  );
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("priceCents");
});

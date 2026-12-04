import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import {
  adjustments,
  billParts,
  closures,
  drawerEvents,
  shifts,
  tickets,
} from "./schema";

/**
 * Ten of the same press at once, on every till path where a read decides and
 * a write acts: tendering, splitting, joining, refunding and counting out.
 */

const N = 10;
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let userId: string;
let headers: Headers;
let productId: string;
let variantId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const call = (path: string, body?: unknown, method = "POST") =>
  app.request(`http://localhost${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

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
    email: `pos-races-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Till races ${suffix}`, slug: `till-races-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(await call("/api/shop/products", { name: "Bun", priceCents: 250 }));
  productId = made.product.id;
  variantId = made.variant.id;
  await call(
    `/api/shop/products/${productId}`,
    { status: "published" },
    "PATCH",
  );
  await call("/api/pos/drawers", { openingFloatCents: 5000 });
});

afterAll(async () => {
  // Everything here cascades from the organization.
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

async function rungUp(quantity = 1, variant = variantId) {
  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", { orderType: "takeaway", terminalId: "T1" }),
  );
  const rung = await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId: variant,
    quantity,
  });
  if (!rung.ok) throw new Error(`ring: ${await rung.text()}`);
  return ticket.ticket.id;
}

const all = <T>(make: (i: number) => T | Promise<T>) =>
  Promise.all(Array.from({ length: N }, (_, i) => make(i)));

const cashSalesFor = async (ticketId: string) =>
  db
    .select()
    .from(drawerEvents)
    .where(
      and(
        eq(drawerEvents.organizationId, orgId),
        eq(drawerEvents.ticketId, ticketId),
        eq(drawerEvents.kind, "sale"),
      ),
    );

/** Every paid sale in this business, across every order the till placed. */
const paidInShop = async () =>
  (
    (await db.execute(
      sql`select count(*)::int as n from shop.orders
          where organization_id = ${orgId} and paid_at is not null`,
    )) as unknown as { n: number }[]
  )[0]?.n ?? 0;

test("ten presses of pay on one ticket take the money once", async () => {
  const id = await rungUp();
  const before = await paidInShop();
  const results = await all(() =>
    call(`/api/pos/tickets/${id}/tender`, {
      method: "cash",
      tenderedCents: 500,
    }),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect(await cashSalesFor(id)).toHaveLength(1);
  expect(await paidInShop()).toBe(before + 1);
}, 60_000);

test("ten presses of pay on one share of a split bill take it once", async () => {
  const id = await rungUp(2);
  const split = await json<{ parts: { id: string }[] }>(
    await call(`/api/pos/tickets/${id}/split`, { ways: 2 }),
  );
  const share = split.parts[0]?.id as string;
  const results = await all(() =>
    call(`/api/pos/tickets/${id}/tender`, {
      method: "cash",
      tenderedCents: 1000,
      partId: share,
    }),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect(await cashSalesFor(id)).toHaveLength(1);
}, 60_000);

test("ten splits of one bill at once leave one set of shares that adds up", async () => {
  const id = await rungUp(3);
  await all(() => call(`/api/pos/tickets/${id}/split`, { ways: 3 }));
  const parts = await db
    .select()
    .from(billParts)
    .where(eq(billParts.ticketId, id));
  expect(parts).toHaveLength(3);
  expect(parts.reduce((n, p) => n + p.amountCents, 0)).toBe(750);
}, 60_000);

test("ten joins of one bill into another move its lines once", async () => {
  const into = await rungUp(1);
  const from = await rungUp(2);
  const results = await all(() =>
    call(`/api/pos/tickets/${into}/merge`, { from }),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  const read = await json<{ lines: { quantity: number }[] }>(
    await call(`/api/pos/tickets/${into}`, undefined, "GET"),
  );
  expect(read.lines.reduce((n, l) => n + l.quantity, 0)).toBe(3);
}, 60_000);

test("ten refunds of one sale at once hand it back once", async () => {
  const id = await rungUp();
  const paid = await call(`/api/pos/tickets/${id}/tender`, {
    method: "cash",
    tenderedCents: 500,
  });
  expect(paid.ok).toBe(true);
  const results = await all(() =>
    call(`/api/pos/tickets/${id}/refund`, { reason: "cold" }),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  const back = await db
    .select()
    .from(adjustments)
    .where(and(eq(adjustments.ticketId, id), eq(adjustments.kind, "refund")));
  expect(back).toHaveLength(1);
  const cash = await db
    .select()
    .from(drawerEvents)
    .where(and(eq(drawerEvents.ticketId, id), eq(drawerEvents.kind, "refund")));
  expect(cash).toHaveLength(1);
}, 60_000);

test("ten tills selling the last three: three sales and no oversell", async () => {
  const made = await json<{ product: { id: string }; variant: { id: string } }>(
    await call("/api/shop/products", {
      name: "Scarce",
      priceCents: 400,
      stockQty: 3,
    }),
  );
  await call(
    `/api/shop/products/${made.product.id}`,
    { status: "published" },
    "PATCH",
  );
  const ids: string[] = [];
  for (let i = 0; i < N; i++) {
    const ticket = await json<{ ticket: { id: string } }>(
      await call("/api/pos/tickets", {
        orderType: "takeaway",
        terminalId: "T1",
      }),
    );
    const rung = await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
      productId: made.product.id,
      variantId: made.variant.id,
      quantity: 1,
    });
    // Ringing does not hold stock, so all ten get onto a ticket.
    if (rung.ok) ids.push(ticket.ticket.id);
  }
  const results = await Promise.all(
    ids.map((id) =>
      call(`/api/pos/tickets/${id}/tender`, {
        method: "cash",
        tenderedCents: 500,
      }),
    ),
  );
  expect(results.filter((r) => r.ok).length).toBeLessThanOrEqual(3);
  const [stock] = (await db.execute(
    sql`select coalesce(sum(quantity), 0)::int as q, coalesce(sum(allocated), 0)::int as a
          from shop.stock where variant_id = ${made.variant.id}`,
  )) as unknown as { q: number; a: number }[];
  expect(stock?.a).toBeLessThanOrEqual(stock?.q ?? 0);
}, 60_000);

test("ten counts of one drawer at once close it once", async () => {
  const drawer = (await db.execute(
    sql`select id from pos.drawers where organization_id = ${orgId} and status = 'open' limit 1`,
  )) as unknown as { id: string }[];
  const drawerId = drawer[0]?.id as string;
  const results = await all(() =>
    call(`/api/pos/drawers/${drawerId}/close`, { countedCents: 5000 }),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  const z = await db
    .select()
    .from(closures)
    .where(eq(closures.drawerId, drawerId));
  expect(z).toHaveLength(1);
  const entries = (await db.execute(
    sql`select count(*)::int as n from journal_entries
          where organization_id = ${orgId} and source = ${`pos-closure:${drawerId}`}`,
  )) as unknown as { n: number }[];
  expect(entries[0]?.n ?? 0).toBeLessThanOrEqual(1);
}, 60_000);

test("a ticket another till holds is refused, and a dead hold frees itself", async () => {
  const id = await rungUp();
  await db
    .update(tickets)
    .set({ claimExpiresAt: new Date(Date.now() + 60_000) })
    .where(eq(tickets.id, id));
  const refused = await call(`/api/pos/tickets/${id}/tender`, {
    method: "cash",
    tenderedCents: 500,
  });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { busy?: boolean }).busy).toBe(true);

  // A request that died holding it: past its time, so the next one wins.
  await db
    .update(tickets)
    .set({ claimExpiresAt: new Date(Date.now() - 1000) })
    .where(eq(tickets.id, id));
  const paid = await call(`/api/pos/tickets/${id}/tender`, {
    method: "cash",
    tenderedCents: 500,
  });
  expect(paid.ok).toBe(true);
  const [after] = await db
    .select({ claimExpiresAt: tickets.claimExpiresAt })
    .from(tickets)
    .where(eq(tickets.id, id));
  expect(after?.claimExpiresAt).toBeNull();
});

test("ten voids of one unit at once void it once", async () => {
  const id = await rungUp(1);
  const read = await json<{ lines: { id: string }[] }>(
    await call(`/api/pos/tickets/${id}`, undefined, "GET"),
  );
  const lineId = read.lines[0]?.id as string;
  const results = await all(() =>
    call(`/api/pos/tickets/${id}/void`, { lineId, quantity: 1, reason: "x" }),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect(results.filter((r) => !r.ok).map((r) => r.status)).toEqual(
    Array(N - 1).fill(409),
  );
  const voids = await db
    .select()
    .from(adjustments)
    .where(and(eq(adjustments.ticketId, id), eq(adjustments.kind, "void")));
  expect(voids).toHaveLength(1);
}, 60_000);

test("ten opens of a drawer at once open one", async () => {
  // The drawer from beforeAll was counted out above, so none is open now.
  const results = await all(() =>
    call("/api/pos/drawers", { openingFloatCents: 1000 }),
  );
  expect(results.filter((r) => r.status === 201)).toHaveLength(1);
  expect(results.filter((r) => r.status === 409)).toHaveLength(N - 1);
  const open = (await db.execute(
    sql`select count(*)::int as n from pos.drawers
          where organization_id = ${orgId} and user_id = ${userId} and status = 'open'`,
  )) as unknown as { n: number }[];
  expect(open[0]?.n).toBe(1);
}, 60_000);

test("ten clock-ins at once start one shift, and ten clock-outs end it once", async () => {
  const ins = await all(() => call("/api/pos/shifts/clock-in", {}));
  expect(ins.map((r) => r.status)).toEqual(Array(N).fill(200));
  const running = await db
    .select()
    .from(shifts)
    .where(and(eq(shifts.organizationId, orgId), eq(shifts.userId, userId)));
  expect(running.filter((s) => s.endedAt === null)).toHaveLength(1);

  const outs = await all(() => call("/api/pos/shifts/clock-out", {}));
  expect(outs.filter((r) => r.status === 200)).toHaveLength(1);
  expect(outs.filter((r) => r.status === 409)).toHaveLength(N - 1);
}, 60_000);

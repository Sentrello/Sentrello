import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";

/**
 * A rehearsal leaves nothing behind.
 *
 * The flag is easy; the boundary is the feature. Every path a sale touches has
 * to refuse, and the way this is tested is by *measuring* rather than by reading
 * the code: the same till work is done twice, once live and once rehearsing, and
 * what the live run wrote is exactly what the rehearsal must not have.
 *
 * Done the other way round — asserting that the paths we remembered are guarded
 * — the test would pass for ever while a sixth path nobody thought of posted
 * away quietly. The live run is what makes the figures real, so a rehearsal that
 * writes nothing cannot be a rehearsal that does nothing.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let owner: Headers;
let productId: string;
let variantId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const call = (path: string, body?: unknown, method?: string) =>
  app.request(`http://localhost${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: owner,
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

  const up = await signUpAsOwner({
    email: `sandbox-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = up.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Sandbox ${suffix}`, slug: `sandbox-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: owner,
  });

  await call("/api/pos/settings", { tipsEnabled: true }, "PATCH");

  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(await call("/api/shop/products", { name: "Bun", priceCents: 1000 }));
  productId = made.product.id;
  variantId = made.variant.id;
  await call(
    `/api/shop/products/${productId}`,
    { status: "published" },
    "PATCH",
  );
  // Something on the shelf, so a sale has stock to take and a rehearsal has
  // stock to leave alone.
  const houses = await json<{ warehouses: { id: string }[] }>(
    await call("/api/shop/warehouses"),
  );
  const warehouse = houses.warehouses[0];
  if (!warehouse)
    throw new Error("a shop starts with somewhere to keep things");
  await call(
    `/api/shop/warehouses/${warehouse.id}/stock`,
    { variantId, quantity: 100 },
    "PUT",
  );
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, ownerId));
  await db.delete(schema.account).where(eq(schema.account.userId, ownerId));
  await db.delete(schema.user).where(eq(schema.user.id, ownerId));
});

/** Every number the books, the shelf and the takings currently hold. */
async function trace() {
  const one = async (query: ReturnType<typeof sql>) => {
    const rows = (await db.execute(query)) as unknown as { n: number }[];
    return rows[0]?.n ?? 0;
  };
  return {
    entries: await one(sql`select count(*)::int as n from journal_entries
      where organization_id = ${orgId}`),
    lines: await one(sql`select count(*)::int as n from journal_lines jl
      join journal_entries je on je.id = jl.entry_id
      where je.organization_id = ${orgId}`),
    stockMoves: await one(sql`select count(*)::int as n from shop.stock_moves
      where organization_id = ${orgId}`),
    onTheShelf: await one(sql`select coalesce(sum(s.quantity), 0)::int as n
      from shop.stock s join shop.variants v on v.id = s.variant_id
      where v.id = ${variantId}`),
    allocated: await one(sql`select coalesce(sum(s.allocated), 0)::int as n
      from shop.stock s where s.variant_id = ${variantId}`),
    tipRows: await one(sql`select count(*)::int as n from pos.tips
      where organization_id = ${orgId}`),
  };
}

/**
 * A whole evening in one function: a drawer, a bill, a tip, a refund and a
 * count. Everything an owner would do while learning the till, which is exactly
 * what has to leave no trace.
 */
async function anEvening(float: number) {
  const drawer = await json<{ drawer: { id: string } }>(
    await call("/api/pos/drawers", { openingFloatCents: float }),
  );
  const ticket = await json<{ ticket: { id: string; sandbox: boolean } }>(
    await call("/api/pos/tickets", { terminalId: "T1", orderType: "eat_in" }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 2,
  });

  /*
   * The give-aways, because each posts its own entry and none of them is on the
   * path a plain sale takes.
   *
   * The first version of this evening rang a sale, tipped, refunded and counted
   * out — and left the three paths an owner actually reaches for while learning
   * a till untested: taking money off, putting something on the house, and
   * cancelling a line. All three post, and a measurement that does not reach
   * them cannot say they are silent.
   */
  const off = await call(`/api/pos/tickets/${ticket.ticket.id}/discount`, {
    amountCents: 150,
    reason: "a rehearsal of a discount",
  });
  if (off.status !== 200) throw new Error(`discount said ${off.status}`);
  const house = await call(`/api/pos/tickets/${ticket.ticket.id}/comp`, {
    amountCents: 100,
    reason: "a rehearsal of a comp",
  });
  if (house.status !== 200) throw new Error(`comp said ${house.status}`);

  const paid = await call(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
    method: "card",
    card: {
      reference: `ch_${crypto.randomUUID().slice(0, 12)}`,
      tipCents: 300,
    },
  });
  if (paid.status !== 200) throw new Error(`tender said ${paid.status}`);

  const refund = await call(`/api/pos/tickets/${ticket.ticket.id}/refund`, {
    reason: "a rehearsal of a refund",
    amountCents: 500,
  });
  if (refund.status !== 200) throw new Error(`refund said ${refund.status}`);

  /*
   * And a sale cancelled outright, which is its own posting path and the one
   * somebody presses most while they are learning.
   */
  const spoiled = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", { terminalId: "T1", orderType: "eat_in" }),
  );
  await call(`/api/pos/tickets/${spoiled.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  const voided = await call(`/api/pos/tickets/${spoiled.ticket.id}/void`, {
    reason: "a rehearsal of a void",
  });
  if (voided.status !== 200) throw new Error(`void said ${voided.status}`);

  const closed = await call(
    `/api/pos/drawers/${drawer.drawer.id}/close`,
    { countedCents: float + 100 },
    "POST",
  );
  if (closed.status !== 200) throw new Error(`close said ${closed.status}`);

  return { ticketId: ticket.ticket.id, drawerId: drawer.drawer.id };
}

/**
 * The whole feature, measured.
 *
 * Live first, so the figures that follow are known to be the ones real work
 * produces. Then the same evening rehearsed, against a trace taken immediately
 * before it — and every number the live run moved has to be exactly where it
 * was.
 */
test("a rehearsal writes nothing the real thing writes", async () => {
  const before = await trace();
  await anEvening(10_000);
  const live = await trace();

  // The live run is what makes this test meaningful, so it is asserted first.
  expect(live.entries).toBeGreaterThan(before.entries);
  expect(live.stockMoves).toBeGreaterThan(before.stockMoves);
  expect(live.onTheShelf).toBeLessThan(before.onTheShelf);
  expect(live.tipRows).toBeGreaterThan(before.tipRows);

  const on = await call("/api/pos/sandbox", { on: true });
  expect(on.status).toBe(200);

  await anEvening(5_000);
  const after = await trace();

  expect(after.entries).toBe(live.entries);
  expect(after.lines).toBe(live.lines);
  expect(after.stockMoves).toBe(live.stockMoves);
  expect(after.onTheShelf).toBe(live.onTheShelf);
  expect(after.allocated).toBe(live.allocated);
  /*
   * Thirty seconds, because this case is two whole evenings.
   *
   * `anEvening` is a drawer, a bill, a discount, something on the house, a
   * cancelled line, a tender, a tip, a refund and a cash-up — and the case runs
   * it twice, live and rehearsed, because comparing the two is the whole point.
   * Bun's default is five seconds and the shared CI box is a fraction of a
   * laptop's speed: 1.2 seconds for this file here, past five for this one case
   * there. It failed on CI at 00:25 and had never failed locally.
   *
   * A timeout rather than a smaller evening: the three paths an owner reaches
   * for while learning a till — taking money off, putting something on the
   * house, cancelling a line — were added to this deliberately, and a
   * measurement that does not reach them cannot say they are silent.
   */
}, 30_000);

/**
 * A tip taken in a rehearsal is not money anybody is owed.
 *
 * It is recorded — the till took it, and a till that quietly dropped a figure
 * somebody typed would be teaching a lie — but nothing is posted against the
 * liability, so no payout list ever asks the business to hand it over.
 */
test("a rehearsed tip owes nobody anything", async () => {
  const owed = await json<{ owed: { amountCents: number }[] }>(
    await call("/api/pos/tips"),
  );
  // One live evening tipped 300; the rehearsal's tip must not be added to it.
  expect(owed.owed.reduce((n, o) => n + o.amountCents, 0)).toBe(300);
});

/** And the order says for itself that it was a rehearsal. */
test("a rehearsed sale is a test order, and is not in the takings", async () => {
  const marked = (await db.execute(
    sql`select count(*)::int as n from shop.orders
        where organization_id = ${orgId} and rehearsal = true`,
  )) as unknown as { n: number }[];
  expect(marked[0]?.n ?? 0).toBeGreaterThan(0);

  /*
   * The figures across the top of the order list are the ones somebody reads to
   * an accountant, and they are computed over the whole shop rather than the
   * page. The live evening rang two buns at ten pounds, took 1.50 off and 1.00
   * on the house, and gave 5.00 back: 12.50 kept. The rehearsal did the same
   * again and must not be in this.
   */
  const list = await json<{
    orders: { rehearsal: boolean }[];
    totals: { paidCount: number; paidCents: number };
  }>(await call("/api/shop/orders"));
  expect(list.orders.some((o) => o.rehearsal)).toBe(true);
  expect(list.totals.paidCount).toBe(1);
  expect(list.totals.paidCents).toBe(1250);
});

/**
 * The paper says it too.
 *
 * A slip that looks exactly like a receipt is a claim that money changed hands,
 * and practice paper ends up in a till drawer, a customer's pocket or an expense
 * claim like any other. Same remedy as a reprint: say it at the top, where the
 * eye lands.
 */
test("a rehearsal prints as one", async () => {
  const bill = (await db.execute(
    sql`select id from pos.tickets
        where organization_id = ${orgId} and sandbox = true and status = 'closed'
        limit 1`,
  )) as unknown as { id: string }[];
  const id = bill[0]?.id;
  if (!id) throw new Error("the rehearsed evening left no closed bill");

  const slip = await json<{ text: string }>(
    await call(`/api/pos/tickets/${id}/receipt`, { channel: "screen" }),
  );
  expect(slip.text).toContain("NOT A SALE");
  expect(slip.text).toContain("no money changed hands");
});

/**
 * Going live says what it is about to start doing.
 *
 * The words are part of the feature. Somebody who has spent an afternoon
 * pressing buttons for practice is one press away from taking real money, and a
 * switch that flipped quietly would be the worst place in the product for a
 * surprise.
 */
test("going live says what changes, and the wipe refuses until then", async () => {
  const stillIn = await call("/api/pos/sandbox", undefined, "DELETE");
  expect(stillIn.status).toBe(409);

  const out = await json<{ sandbox: boolean; note: string }>(
    await call("/api/pos/sandbox", { on: false }),
  );
  expect(out.sandbox).toBe(false);
  expect(out.note).toContain("real money");
  expect(out.note).toContain("books");
});

/** And the practice can be thrown away without touching a real sale. */
test("the wipe takes the rehearsals and leaves the real sales", async () => {
  const count = async (query: ReturnType<typeof sql>) => {
    const rows = (await db.execute(query)) as unknown as { n: number }[];
    return rows[0]?.n ?? 0;
  };
  const realBefore = await count(
    sql`select count(*)::int as n from pos.tickets
        where organization_id = ${orgId} and sandbox = false`,
  );
  const before = await trace();

  const wiped = await json<{ bills: number; orders: number; drawers: number }>(
    await call("/api/pos/sandbox", undefined, "DELETE"),
  );
  expect(wiped.bills).toBeGreaterThan(0);
  expect(wiped.orders).toBeGreaterThan(0);
  expect(wiped.drawers).toBeGreaterThan(0);

  expect(
    await count(
      sql`select count(*)::int as n from pos.tickets
          where organization_id = ${orgId} and sandbox = true`,
    ),
  ).toBe(0);
  expect(
    await count(
      sql`select count(*)::int as n from pos.tickets
          where organization_id = ${orgId} and sandbox = false`,
    ),
  ).toBe(realBefore);
  expect(
    await count(
      sql`select count(*)::int as n from shop.orders
          where organization_id = ${orgId} and rehearsal = true`,
    ),
  ).toBe(0);

  // The books are untouched by a wipe, because nothing was ever posted for the
  // rows it deleted — and the live evening's entries are still there.
  const after = await trace();
  expect(after.entries).toBe(before.entries);
  expect(after.stockMoves).toBe(before.stockMoves);
});

/**
 * The guard the feature actually rests on.
 *
 * Every posting path in the till asks one function whether the books are open,
 * so a new path either asks it or is wrong. Reading `postToLedger` directly is
 * how the five paths before it were written, and it is invisible in testing: a
 * rehearsal sale posts and nobody notices until an accountant does.
 */
test("no posting path reads the ledger switch for itself", async () => {
  const files = [...new Bun.Glob("*.ts").scanSync(import.meta.dir)]
    .filter((name) => !name.endsWith(".test.ts") && name !== "books.ts")
    .filter((name) => name !== "shop-api.ts");

  const offenders: string[] = [];
  for (const name of files) {
    const body = await Bun.file(`${import.meta.dir}/${name}`).text();
    if (body.includes("postToLedger")) offenders.push(name);
  }

  expect(offenders).toEqual([]);
});

/**
 * A sum past what 32 bits hold.
 *
 * What the sandbox holds is a sum over every rehearsal, cast to a 32-bit
 * integer: two practice sales of $15M each and the screen that offers the
 * wipe answered a 500 instead of the figure.
 */
test("what the sandbox holds still reads past $21,474,836.47", async () => {
  const { tickets } = await import("./schema");
  await db.insert(tickets).values(
    [0, 1].map((n) => ({
      organizationId: orgId,
      number: `BIG-${suffix}-${n}`,
      sandbox: true,
      status: "closed",
      paidCents: 1_500_000_000,
    })),
  );
  try {
    const res = await call("/api/pos/sandbox");
    expect(res.status).toBe(200);
    const body = await json<{ held: { takenCents: number } }>(res);
    expect(body.held.takenCents).toBeGreaterThanOrEqual(3_000_000_000);
    expect(typeof body.held.takenCents).toBe("number");
  } finally {
    await db.execute(
      sql`delete from ${tickets} where organization_id = ${orgId} and number like ${`BIG-${suffix}-%`}`,
    );
  }
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { partsIn } from "@sentrello/db/timezone";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import { taxShareOf } from "./adjustments";
import posModule from "./index";
import { adjustments, tickets } from "./schema";

/**
 * The controls: the four ways a sale is corrected, and who may do each.
 *
 * Every one of these tests exists because without it a till is a way to steal.
 * A void that leaves no record, a discount with no ceiling, a comp that looks
 * like a lost sale and a refund that does not reverse the revenue are four
 * different holes in the same bucket — and the assertion that matters in all of
 * them is the last one in each test: **the books balance, and they say what
 * happened.**
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let owner: Headers;
/** A counter shift: may sell and may void, may not refund and may not manage. */
let counterId: string;
let counter: Headers;
let productId: string;
let variantId: string;
/** Two more products, so a sale can carry three separate lines. */
const extras: { productId: string; variantId: string }[] = [];

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const call = (path: string, headers: Headers, body?: unknown) =>
  app.request(`http://localhost${path}`, {
    method: body === undefined ? "GET" : "POST",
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
    email: `controls-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "The Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = signUp.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Controls ${suffix}`, slug: `controls-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: owner,
  });

  /*
   * A role the business defined, not one this module invented.
   *
   * The whole point of the permission design here is that it says nothing new:
   * `sell`, `void`, `refund` and `manage` were already the till's vocabulary in
   * the platform's access control, and the controls hang off them.
   */
  await auth.api.createOrgRole({
    body: {
      organizationId: orgId,
      role: `counter-${suffix}`,
      permission: {
        dashboard: ["read"],
        pos: ["read", "sell", "void"],
      },
    },
    headers: owner,
  });

  const second = await signUpAsOwner({
    email: `counter-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Sam on the counter",
  });
  const counterCookie = second.headers.get("set-cookie");
  if (!counterCookie) throw new Error("sign-up returned no session cookie");
  counterId = second.response.user.id;
  counter = new Headers({
    cookie: counterCookie,
    "content-type": "application/json",
  });
  const added = await auth.api.addMember({
    body: { userId: counterId, role: "customer", organizationId: orgId },
    headers: owner,
  });
  await auth.api.updateMemberRole({
    body: {
      memberId: (added as { id: string }).id,
      role: `counter-${suffix}`,
      organizationId: orgId,
    },
    headers: owner,
  });
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: counter,
  });

  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(
    await call("/api/shop/products", owner, {
      name: `Coffee ${suffix}`,
      priceCents: 1000,
    }),
  );
  productId = made.product.id;
  variantId = made.variant.id;
  await app.request(`http://localhost/api/shop/products/${productId}`, {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({ status: "published" }),
  });

  /*
   * Two more at the same price, so a sale can have three *separate* lines.
   *
   * Three of one product consolidates into one line, and one line's shares are
   * exact however they are rounded — the caller differences two cumulative
   * reads. What needs three lines is the *partition across* them: each line's
   * share has to start where the previous one ended, or three lines of 1000 on
   * a sale paid at 2500 come out 833 each and leave a penny unrefundable.
   */
  for (const name of [`Tea ${suffix}`, `Cake ${suffix}`]) {
    const other = await json<{
      product: { id: string };
      variant: { id: string };
    }>(await call("/api/shop/products", owner, { name, priceCents: 1000 }));
    await app.request(
      `http://localhost/api/shop/products/${other.product.id}`,
      {
        method: "PATCH",
        headers: owner,
        body: JSON.stringify({ status: "published" }),
      },
    );
    extras.push({ productId: other.product.id, variantId: other.variant.id });
  }
});

afterAll(async () => {
  await db
    .delete(schema.organizationRole)
    .where(eq(schema.organizationRole.organizationId, orgId));
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db
    .delete(schema.session)
    .where(inArray(schema.session.userId, [ownerId, counterId]));
  await db
    .delete(schema.account)
    .where(inArray(schema.account.userId, [ownerId, counterId]));
  await db
    .delete(schema.user)
    .where(inArray(schema.user.id, [ownerId, counterId]));
});

/**
 * A ticket with `howMany` coffees on it, rung up by whoever is asking.
 *
 * Eaten in, so it can be sent to the kitchen before it is paid for; a takeaway
 * is money first and refuses that.
 */
async function ring(headers: Headers, howMany = 1) {
  const { ticket } = await json<{ ticket: { id: string; number: string } }>(
    await call("/api/pos/tickets", headers, {
      orderType: "eat_in",
      terminalId: "T1",
    }),
  );
  for (let i = 0; i < howMany; i++) {
    await call(`/api/pos/tickets/${ticket.id}/lines`, headers, {
      productId,
      variantId,
      quantity: 1,
    });
  }
  return ticket;
}

async function read(headers: Headers, ticketId: string) {
  return json<{
    ticket: { status: string };
    lines: { id: string; quantity: number; unitPriceCents: number }[];
    totals: { totalCents: number } | null;
  }>(await call(`/api/pos/tickets/${ticketId}`, headers));
}

/** Every debit and credit on one journal source, so an entry can be read. */
async function entry(source: string) {
  const rows = (await db.execute(
    sql`select a.code, sum(jl.debit_cents)::int as debits,
               sum(jl.credit_cents)::int as credits
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId} and je.source = ${source}
        group by a.code order by a.code`,
  )) as unknown as { code: string; debits: number; credits: number }[];
  return rows;
}

/** What one account is standing at, across everything posted so far. */
async function balance(code: string): Promise<number> {
  const rows = (await db.execute(
    sql`select coalesce(sum(jl.debit_cents - jl.credit_cents), 0)::int as net
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId} and a.code = ${code}`,
  )) as unknown as { net: number }[];
  return rows[0]?.net ?? 0;
}

/**
 * The invariant behind every test in this file.
 *
 * Not "the entry we just posted balances" — `postJournalEntry` throws if one
 * does not — but that the whole of this business's books do, after everything
 * the till has done to them.
 */
async function booksBalance() {
  const rows = (await db.execute(
    sql`select sum(jl.debit_cents)::int as debits, sum(jl.credit_cents)::int as credits
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        where je.organization_id = ${orgId}`,
  )) as unknown as { debits: number; credits: number }[];
  expect(rows[0]?.debits ?? 0).toBe(rows[0]?.credits ?? 0);
}

test("a void before the sale completes leaves nothing in the books", async () => {
  const ticket = await ring(counter, 2);
  const before = await read(counter, ticket.id);
  expect(before.totals?.totalCents).toBe(2000);

  const voided = await call(`/api/pos/tickets/${ticket.id}/void`, counter, {
    lineId: before.lines[0]?.id,
    quantity: 1,
    reason: "rang up twice",
  });
  expect(voided.status).toBe(200);

  const after = await read(counter, ticket.id);
  expect(after.totals?.totalCents).toBe(1000);

  // The record survives the thing it undid. Ring it up, take the cash, void it
  // once the customer has gone is invisible unless this row exists.
  const rows = await db
    .select()
    .from(adjustments)
    .where(
      and(
        eq(adjustments.organizationId, orgId),
        eq(adjustments.ticketId, ticket.id),
      ),
    );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.kind).toBe("void");
  expect(rows[0]?.amountCents).toBe(1000);
  expect(rows[0]?.performedBy).toBe(counterId);
  expect(rows[0]?.reason).toBe("rang up twice");

  // And the books never heard about it: nothing was sold and nobody paid.
  const posted = (await db.execute(
    sql`select count(*)::int as n from journal_entries
        where organization_id = ${orgId} and source like ${`%${ticket.id}%`}`,
  )) as unknown as { n: number }[];
  expect(posted[0]?.n).toBe(0);
  await booksBalance();
});

test("a void needs a reason and a permission", async () => {
  const ticket = await ring(counter, 1);
  const silent = await call(`/api/pos/tickets/${ticket.id}/void`, counter, {
    reason: "   ",
  });
  expect(silent.status).toBe(400);

  // The whole sale, which closes the ticket rather than deleting it.
  const all = await call(`/api/pos/tickets/${ticket.id}/void`, counter, {
    reason: "customer changed their mind",
  });
  expect(all.status).toBe(200);
  expect((await read(counter, ticket.id)).ticket.status).toBe("voided");

  // And a voided sale cannot then be tendered.
  const late = await call(`/api/pos/tickets/${ticket.id}/tender`, counter, {
    method: "cash",
    tenderedCents: 1000,
  });
  expect(late.status).toBe(409);
});

test("a comp lands as an expense, and the customer pays the rest", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const ticket = await ring(owner, 2);
  const view = await read(owner, ticket.id);

  // A counter shift may not give things away. That is the same judgement as
  // handing money back, and it is the same permission.
  const refused = await call(`/api/pos/tickets/${ticket.id}/comp`, counter, {
    lineId: view.lines[0]?.id,
    reason: "spilled it",
  });
  expect(refused.status).toBe(403);

  const comped = await json<{ dueCents: number }>(
    await call(`/api/pos/tickets/${ticket.id}/comp`, owner, {
      lineId: view.lines[0]?.id,
      // One of the two, not the line: a comp with no amount is the whole of
      // whatever it names, and this customer is only getting one free.
      amountCents: 1000,
      reason: "spilled it",
    }),
  );
  expect(comped.dueCents).toBe(1000);

  const paid = await json<{
    dueCents: number;
    compCents: number;
    changeCents: number;
  }>(
    await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
      method: "cash",
      tenderedCents: 1000,
    }),
  );
  expect(paid.dueCents).toBe(1000);
  expect(paid.compCents).toBe(1000);
  expect(paid.changeCents).toBe(0);

  /*
   * Two coffees were sold and one was given away. Income is 2,000 because that
   * is what was sold; Cash is 1,000 because that is what was handed over; and
   * the difference is an expense with a name, not a shortfall in takings.
   */
  const comp = await entry(`pos-comp:${ticket.id}`);
  expect(comp).toEqual([
    { code: "1085", debits: 0, credits: 1000 },
    { code: "6900", debits: 1000, credits: 0 },
  ]);
  // It meets the sale in Till Discounts Clearing, which nets to nothing, and
  // Cash moved by the thousand that arrived and nothing else.
  expect(await balance("1085")).toBe(0);
  await booksBalance();

  // The drawer was told about the thousand that arrived and nothing about the
  // thousand that did not.
  const drawer = await json<{ expectedCents: number }>(
    await call("/api/pos/drawers/current", owner),
  );
  expect(drawer.expectedCents).toBe(1000);
});

test("a discount inside the counter's own limit needs nobody", async () => {
  const ticket = await ring(counter, 1);
  const given = await json<{
    discount: { amountCents: number; approvedBy: string | null };
    dueCents: number;
  }>(
    await call(`/api/pos/tickets/${ticket.id}/discount`, counter, {
      percent: 10,
      reason: "regular",
    }),
  );
  expect(given.discount.amountCents).toBe(100);
  expect(given.discount.approvedBy).toBeNull();
  expect(given.dueCents).toBe(900);
});

test("beyond it, a manager has to be the one giving it", async () => {
  const ticket = await ring(counter, 1);
  const refused = await call(
    `/api/pos/tickets/${ticket.id}/discount`,
    counter,
    {
      percent: 50,
      reason: "friend of the owner",
    },
  );
  expect(refused.status).toBe(403);
  expect(await json<{ error: string }>(refused)).toMatchObject({
    error: "a manager has to approve more than 10% or 10.00 off",
  });

  const allowed = await json<{ discount: { approvedBy: string | null } }>(
    await call(`/api/pos/tickets/${ticket.id}/discount`, owner, {
      percent: 50,
      reason: "friend of the owner",
    }),
  );
  // Somebody's authority is on the row. There is no till PIN to pretend it was
  // anybody else's.
  expect(allowed.discount.approvedBy).toBe(ownerId);
});

test("a limit cannot be got round in instalments", async () => {
  const ticket = await ring(counter, 1);
  const first = await call(`/api/pos/tickets/${ticket.id}/discount`, counter, {
    percent: 10,
    reason: "regular",
  });
  expect(first.status).toBe(200);
  const second = await call(`/api/pos/tickets/${ticket.id}/discount`, counter, {
    percent: 10,
    reason: "regular again",
  });
  expect(second.status).toBe(403);
});

test("a discount reaches the books as a discount, not as less income", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const ticket = await ring(owner, 1);
  await call(`/api/pos/tickets/${ticket.id}/discount`, owner, {
    amountCents: 250,
    reason: "damaged cup",
  });

  const paid = await json<{
    dueCents: number;
    changeCents: number;
    order: { id: string; totalCents: number };
  }>(
    await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
      method: "cash",
      tenderedCents: 1000,
    }),
  );
  expect(paid.dueCents).toBe(750);
  expect(paid.changeCents).toBe(250);

  /*
   * And the order says the same thing the till does.
   *
   * It said 1000 taken against a 1000 sale, because the discount never
   * reached Shop — so the customer's spend was overstated by every discount
   * ever given, and Shop's own refund route, which allows back at most what
   * was paid, would have handed back 250 nobody paid.
   */
  const [order] = await db.execute<{
    total_cents: number;
    paid_cents: number;
  }>(sql`select total_cents, paid_cents from shop.orders
         where id = ${paid.order.id}`);
  expect(order).toMatchObject({ total_cents: 1000, paid_cents: 750 });

  // Sales Discounts carries what was given away; Cash carries what arrived,
  // and the discount never passed through it.
  expect(await entry(`pos-discount:${ticket.id}`)).toEqual([
    { code: "1085", debits: 0, credits: 250 },
    { code: "4100", debits: 250, credits: 0 },
  ]);
  expect(await balance("1085")).toBe(0);
  await booksBalance();
});

test("a refund reverses the revenue and takes the cash back out", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const cashBefore = await balance("1000");
  const incomeBefore = await balance("4000");

  const ticket = await ring(owner, 1);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 1000,
  });
  expect(await balance("1000")).toBe(cashBefore + 1000);

  // Not the counter's to give back, however sure they are.
  const refused = await call(`/api/pos/tickets/${ticket.id}/refund`, counter, {
    reason: "cold",
  });
  expect(refused.status).toBe(403);

  const done = await json<{ refundedCents: number }>(
    await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
      reason: "cold",
    }),
  );
  expect(done.refundedCents).toBe(1000);

  // Back where it started: the money never happened, and the books say so.
  expect(await balance("1000")).toBe(cashBefore);
  expect(await balance("4000")).toBe(incomeBefore);
  await booksBalance();

  // Out of the same box it went into.
  const drawer = await json<{
    events: { kind: string; amountCents: number }[];
  }>(await call("/api/pos/drawers/current", owner));
  expect(drawer.events.find((e) => e.kind === "refund")?.amountCents).toBe(
    -1000,
  );

  // And once only. A queue draining after an outage must not hand it back
  // twice.
  const again = await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
    reason: "cold",
  });
  expect(again.status).toBe(409);
});

/**
 * And not from the Shop's order screen, which says where instead.
 *
 * No processor took a till sale, and the Shop's refund was answering that the
 * order's payment connection was "no longer used" — a connection it never had.
 */
test("the Shop sends a till sale's refund back to the till", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const ticket = await ring(owner, 1);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 1000,
  });
  const [row] = await db
    .select({ orderId: tickets.orderId })
    .from(tickets)
    .where(eq(tickets.id, ticket.id));
  const res = await call(`/api/shop/orders/${row?.orderId}/refund`, owner, {});
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toContain("till");
});

test("refunding a discounted sale puts the discount back too", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const cashBefore = await balance("1000");
  const givenBefore = await balance("4100");
  const incomeBefore = await balance("4000");

  const ticket = await ring(owner, 1);
  await call(`/api/pos/tickets/${ticket.id}/discount`, owner, {
    amountCents: 200,
    reason: "loyalty",
  });
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 800,
  });
  expect(await balance("1000")).toBe(cashBefore + 800);
  expect(await balance("4100")).toBe(givenBefore + 200);

  await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
    reason: "wrong order",
  });

  /*
   * Everything back to nothing. A refund that reversed the sale and left the
   * two hundred sitting in Sales Discounts would be claiming the business gave
   * away money on a sale that no longer exists.
   */
  expect(await balance("1000")).toBe(cashBefore);
  expect(await balance("4100")).toBe(givenBefore);
  expect(await balance("4000")).toBe(incomeBefore);
  await booksBalance();
});

test("a card sale is refunded at the processor, never out of the drawer", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const cashBefore = await balance("1000");
  const transitBefore = await balance("1080");
  const ticket = await ring(owner, 1);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, { method: "card" });
  // In the books the same way: card money waits in transit, never in Cash.
  expect(await balance("1000")).toBe(cashBefore);
  expect(await balance("1080")).toBe(transitBefore + 1000);
  await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
    reason: "returned",
  });
  expect(await balance("1000")).toBe(cashBefore);
  expect(await balance("1080")).toBe(transitBefore);

  const drawer = await json<{
    events: { kind: string; ticketId: string | null }[];
  }>(await call("/api/pos/drawers/current", owner));
  expect(
    drawer.events.some((e) => e.kind === "refund" && e.ticketId === ticket.id),
  ).toBe(false);
  await booksBalance();
});

/**
 * Money off a card sale comes off the card money, and Cash never moves.
 *
 * Shop posts the goods at their price and the till takes the discount back
 * off Cash, so the card part is posted exactly and Cash takes the remainder —
 * which, on a card sale, is precisely the discount the relief entry removes.
 */
test("a discounted card sale leaves Cash where it was", async () => {
  const cashBefore = await balance("1000");
  const transitBefore = await balance("1080");
  const ticket = await ring(owner, 1);
  await call(`/api/pos/tickets/${ticket.id}/discount`, owner, {
    amountCents: 100,
    reason: "regular",
  });
  const paid = await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "card",
  });
  expect(paid.status).toBe(200);
  expect(await balance("1000")).toBe(cashBefore);
  expect(await balance("1080")).toBe(transitBefore + 900);
  // Not even in and back out: no line on Cash at all, so a cash-flow
  // statement does not count the discount once arriving and once leaving.
  const touched = (await db.execute(
    sql`select count(*)::int as n from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId} and a.code = '1000'
          and (je.source like ${`%${ticket.id}%`}
               or je.source = 'shop-order:' || (
                 select order_id::text from pos.tickets where id = ${ticket.id}))`,
  )) as unknown as { n: number }[];
  expect(touched[0]?.n).toBe(0);
  await booksBalance();
});

test("an unpaid sale is voided, not refunded", async () => {
  const ticket = await ring(owner, 1);
  const wrong = await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
    reason: "changed their mind",
  });
  expect(wrong.status).toBe(409);
  expect(await json<{ error: string }>(wrong)).toMatchObject({
    error: "nobody has paid for that yet — void it instead",
  });
});

test("a business can move the ceiling, and only a manager may", async () => {
  const refused = await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers: counter,
    body: JSON.stringify({ staffDiscountMaxPct: 90 }),
  });
  expect(refused.status).toBe(403);

  const saved = await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({
      staffDiscountMaxPct: 25,
      staffDiscountMaxCents: null,
    }),
  });
  expect(saved.status).toBe(200);

  const ticket = await ring(counter, 1);
  const now = await call(`/api/pos/tickets/${ticket.id}/discount`, counter, {
    percent: 25,
    reason: "the new policy",
  });
  expect(now.status).toBe(200);

  // Put it back, so the tests after this one read the same shop.
  await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({
      staffDiscountMaxPct: 10,
      staffDiscountMaxCents: 1000,
    }),
  });
});

/**
 * A discount comes off the gross, so part of what was given away was tax.
 *
 * A unit test rather than a sale, because a counter sale carries no address
 * and therefore no tax rate today — see the audit. The arithmetic is the half
 * that has to be right before that is fixed: 9.975% QST on a 10.00 coffee is
 * 91 cents of the 11.00 charged, and a 2.75 discount takes 23 of them with it.
 */
test("a discount takes its share of the tax with it", () => {
  expect(taxShareOf(275, 1100, 91)).toBe(23);
  expect(taxShareOf(1100, 1100, 91)).toBe(91);
  expect(taxShareOf(0, 1100, 91)).toBe(0);
  expect(taxShareOf(275, 0, 0)).toBe(0);
});

/**
 * The name a sale is called by, per till and per day.
 *
 * Two defects in one: the server counted every ticket a terminal had ever
 * minted, so "forty-one" in September was "nine hundred and six" by November;
 * and every terminal called itself T1, so two tills in one shop minted the same
 * names for different sales.
 *
 * Resetting daily means the day has to be part of the name, which is also the
 * shape a dark terminal mints for itself — so the two counters can now reach
 * the same answer, and the server takes the next free one rather than failing.
 */
test("a sale is named for its till and its day, and never twice", async () => {
  const one = await ring(owner, 0);
  const today = new Date();
  const day = `${String(today.getFullYear()).slice(2)}${String(
    today.getMonth() + 1,
  ).padStart(2, "0")}${String(today.getDate()).padStart(2, "0")}`;
  expect(one.number.startsWith(`T1-${day}-`)).toBe(true);

  // A second till is a second sequence, not a collision.
  const other = await json<{ ticket: { number: string } }>(
    await call("/api/pos/tickets", owner, {
      orderType: "takeaway",
      terminalId: "T2",
    }),
  );
  expect(other.ticket.number.startsWith(`T2-${day}-`)).toBe(true);

  // And a name a dark terminal already minted for itself does not break the
  // next sale the server names.
  const taken = Number(one.number.split("-")[2]) + 1;
  await db.execute(
    sql`insert into pos.tickets (organization_id, number, terminal_id)
        values (${orgId}, ${`T1-${day}-${taken}`}, 'T1')`,
  );
  const next = await ring(owner, 0);
  expect(next.number).not.toBe(`T1-${day}-${taken}`);
  expect(next.number.startsWith(`T1-${day}-`)).toBe(true);
});

/**
 * Whose day it is: the shop's, not the host's.
 *
 * The counter reset and the date in the name were both read off the server's
 * own clock, and the offline mint in the browser read UTC — so one numbering
 * scheme had two answers, and neither was the shop's. A shop in Denver on a
 * rented instance in London reset its ticket numbers at six in the evening,
 * mid-service, and stamped every sale after it with tomorrow's date.
 *
 * Asserted with two businesses twenty-five hours apart, because that is the one
 * pair of timezones whose local dates can never agree — so this holds wherever
 * the suite is run, including a CI box on UTC where the old code was right.
 */
test("the day in a sale's name is the shop's day", async () => {
  const dayIn = (zone: string) => {
    const parts = partsIn(new Date(), zone);
    return `${String(parts.year).slice(2)}${String(parts.month).padStart(
      2,
      "0",
    )}${String(parts.day).padStart(2, "0")}`;
  };

  const numbered = async (zone: string) => {
    await db
      .update(schema.organizations)
      .set({ timezone: zone })
      .where(eq(schema.organizations.id, orgId));
    const ticket = await ring(owner, 0);
    return ticket.number.split("-")[1];
  };

  try {
    // +14 and -11: the local dates differ by one, always.
    const ahead = await numbered("Pacific/Kiritimati");
    const behind = await numbered("Pacific/Niue");

    expect(ahead).toBe(dayIn("Pacific/Kiritimati"));
    expect(behind).toBe(dayIn("Pacific/Niue"));
    expect(ahead).not.toBe(behind);
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
  }
});

/**
 * Cancelling and voiding are different acts, and this is the control.
 *
 * Taking off something nobody has started is a keystroke. Taking off something
 * a chef is part way through is a plate of food off the business, and it is the
 * oldest trick at a counter: ring it up, let the kitchen make it, take the
 * money, void it after the customer leaves. Gating the second one and not the
 * first is the best single control in either reference, and until the till
 * could record having told a kitchen anything it could not be built.
 *
 * `counter` here holds `pos:void` and not `pos:refund`, which is the shape of
 * the thing being asserted: they may still cancel freely.
 */
test("a counter cancels what was never sent and cannot void what was", async () => {
  const ticket = await ring(counter, 2);
  const before = await read(counter, ticket.id);
  const lineId = before.lines[0]?.id ?? "";

  // Nothing has gone to the kitchen, so this is theirs to do.
  const cancelled = await call(`/api/pos/tickets/${ticket.id}/void`, counter, {
    lineId,
    quantity: 1,
    reason: "rang it twice",
  });
  expect(cancelled.status).toBe(200);
  expect(
    (await json<{ void: { approvedBy: string | null } }>(cancelled)).void
      .approvedBy,
  ).toBeNull();

  // Send what is left, then try the same thing again.
  const fired = await call(`/api/pos/tickets/${ticket.id}/fire`, counter, {});
  expect(fired.status).toBe(200);
  const chit = await json<{ chit: { lineId: string }[] }>(fired);

  const refused = await call(`/api/pos/tickets/${ticket.id}/void`, counter, {
    lineId: chit.chit[0]?.lineId,
    quantity: 1,
    reason: "sent back",
  });
  expect(refused.status).toBe(403);
  // Said so somebody at a counter knows what to do, not what went wrong.
  expect((await json<{ error: string }>(refused)).error).toContain("manager");

  // And it is still on the sale, because a refusal has to actually refuse.
  const after = await read(counter, ticket.id);
  expect(after.lines[0]?.quantity).toBe(1);

  // The manager can, and the row records whose authority it took.
  const allowed = await call(`/api/pos/tickets/${ticket.id}/void`, owner, {
    lineId: chit.chit[0]?.lineId,
    quantity: 1,
    reason: "sent back",
  });
  expect(allowed.status).toBe(200);
  expect(
    (await json<{ void: { approvedBy: string | null } }>(allowed)).void
      .approvedBy,
  ).toBe(ownerId);
  await booksBalance();
});

/** And a business that does not want the control can say so. */
test("the control is the owner's to turn off", async () => {
  // PATCH, not POST: the settings route takes a partial, and the first version
  // of this case sent a POST, changed nothing, and read the correct 403 as a
  // failure of the setting.
  const setting = (on: boolean) =>
    app.request("http://localhost/api/pos/settings", {
      method: "PATCH",
      headers: owner,
      body: JSON.stringify({ voidMadeNeedsManager: on }),
    });
  expect((await setting(false)).status).toBe(200);

  const ticket = await ring(counter, 1);
  const fired = await call(`/api/pos/tickets/${ticket.id}/fire`, counter, {});
  const chit = await json<{ chit: { lineId: string }[] }>(fired);

  const res = await call(`/api/pos/tickets/${ticket.id}/void`, counter, {
    lineId: chit.chit[0]?.lineId,
    quantity: 1,
    reason: "sent back",
  });
  expect(res.status).toBe(200);

  // Put it back, so nothing after this runs against a shop with it off.
  expect((await setting(true)).status).toBe(200);
});

/**
 * Handing back part of a sale.
 *
 * Three coffees sold and one came back. Until the Shop could apportion a refund
 * this was refused outright, which sent the customer away or sent the cashier to
 * the drawer — and the drawer is where takings go to be made up.
 *
 * What is asserted is the arithmetic, because that is what can be quietly
 * wrong: each part reverses its own share of the revenue, the shares sum to the
 * sale exactly, the drawer gives back exactly what it took, and the books
 * balance after every step.
 */
test("part of a sale can be handed back, and the parts sum to the sale", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const cashBefore = await balance("1000");
  const incomeBefore = await balance("4000");

  // Three coffees at 1000 each.
  const ticket = await ring(owner, 3);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 3000,
  });
  expect(await balance("1000")).toBe(cashBefore + 3000);

  // One of the three.
  const first = await json<{
    refundedCents: number;
    remainingCents: number;
    cashRefundedCents: number;
  }>(
    await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
      reason: "one came back",
      amountCents: 1000,
    }),
  );
  expect(first.refundedCents).toBe(1000);
  expect(first.remainingCents).toBe(2000);
  expect(first.cashRefundedCents).toBe(1000);
  expect(await balance("1000")).toBe(cashBefore + 2000);
  await booksBalance();

  // More than is left is refused, with the figure in it.
  const greedy = await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
    reason: "all of it",
    amountCents: 2500,
  });
  expect(greedy.status).toBe(400);
  expect((await json<{ error: string }>(greedy)).error).toContain("20.00");

  // The rest, named rather than implied.
  const rest = await json<{ refundedCents: number; remainingCents: number }>(
    await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
      reason: "the other two",
      amountCents: 2000,
    }),
  );
  expect(rest.refundedCents).toBe(2000);
  expect(rest.remainingCents).toBe(0);

  // Back where it started, to the penny, by two refunds rather than one.
  expect(await balance("1000")).toBe(cashBefore);
  expect(await balance("4000")).toBe(incomeBefore);
  await booksBalance();

  // And nothing is left to give.
  const over = await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
    reason: "again",
  });
  expect(over.status).toBe(409);
  expect((await json<{ error: string }>(over)).error).toContain("in full");
});

/**
 * The drawer's share is the difference of two running totals.
 *
 * Rounding each part on its own leaves a cent behind — three refunds of a third
 * of 1000 is 333 three times and the drawer is a penny over for ever. This is
 * the case that catches it.
 */
test("three refunds of a third give back exactly what was taken", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const cashBefore = await balance("1000");

  // 1000 in cash, refunded in three parts that do not divide.
  const ticket = await ring(owner, 1);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 1000,
  });

  let handedBack = 0;
  for (const amountCents of [333, 333, 334]) {
    const part = await json<{ cashRefundedCents: number }>(
      await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
        reason: "a third",
        amountCents,
      }),
    );
    handedBack += part.cashRefundedCents;
  }
  // Not 999, and not 1001.
  expect(handedBack).toBe(1000);
  expect(await balance("1000")).toBe(cashBefore);
  await booksBalance();
});

/**
 * A card sale refunded in parts takes nothing out of the drawer at any step.
 *
 * The apportioning must not invent a cash share where there was none — that was
 * the shape of the bug the whole-sale path already has a test for, and a
 * partial refund is where it would come back.
 */
test("a card sale refunded in parts never touches the drawer", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const ticket = await ring(owner, 2);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "card",
    card: { reference: `ch_${crypto.randomUUID().slice(0, 10)}` },
  });

  const part = await json<{ cashRefundedCents: number }>(
    await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
      reason: "one of two",
      amountCents: 1000,
    }),
  );
  expect(part.cashRefundedCents).toBe(0);

  const drawer = await json<{
    events: { kind: string; ticketId: string | null }[];
  }>(await call("/api/pos/drawers/current", owner));
  expect(
    drawer.events.some((e) => e.kind === "refund" && e.ticketId === ticket.id),
  ).toBe(false);
  await booksBalance();
});

/**
 * Part of a discounted sale, which is where the units bite.
 *
 * The sale posted the price of the goods and the money off was posted
 * separately as relief. So "hand back half" is half of what the customer gave,
 * and the books have to reverse half of what was sold — two different figures
 * on the same refund, and briefly there were two conversions between them that
 * round-tripped on an undiscounted sale and would have over-refunded this one
 * by the whole discount.
 */
test("half of a discounted sale hands back half of what was paid", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const cashBefore = await balance("1000");
  const givenBefore = await balance("4100");
  const incomeBefore = await balance("4000");

  // 2000 of goods, 400 off, 1600 handed over.
  const ticket = await ring(owner, 2);
  await call(`/api/pos/tickets/${ticket.id}/discount`, owner, {
    amountCents: 400,
    reason: "loyalty",
  });
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 1600,
  });
  expect(await balance("1000")).toBe(cashBefore + 1600);

  // Half of what they paid.
  const half = await json<{
    refundedCents: number;
    remainingCents: number;
    cashRefundedCents: number;
  }>(
    await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
      reason: "one of two",
      amountCents: 800,
    }),
  );
  expect(half.refundedCents).toBe(800);
  expect(half.remainingCents).toBe(800);
  // Out of the box, and exactly what they handed over for it.
  expect(half.cashRefundedCents).toBe(800);
  expect(await balance("1000")).toBe(cashBefore + 800);
  await booksBalance();

  /*
   * Half the discount comes back with half the sale.
   *
   * The first version of this expected Sales Discounts not to move until the
   * sale finished, on the reasoning that a share of a discount is arithmetic
   * nobody agreed to. The Cash assertion above is what disproved it: the Shop
   * reverses the price of the goods, so a half refund takes 1000 off Cash while
   * 800 leaves the drawer — and the books claim money left that did not until
   * the relief follows in the same proportion. It is exactly as agreed as the
   * tax apportionment on the same refund.
   */
  expect(await balance("4100")).toBe(givenBefore + 200);

  // And the rest finishes it: everything back to nothing, discount included.
  await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
    reason: "the other one",
  });
  expect(await balance("1000")).toBe(cashBefore);
  expect(await balance("4100")).toBe(givenBefore);
  expect(await balance("4000")).toBe(incomeBefore);
  await booksBalance();
});

/**
 * Refunding a line rather than a figure.
 *
 * "One of the three coffees came back" is what somebody at a counter has in
 * front of them, and working the money out from the line is one fewer thing to
 * get wrong while a customer watches. The till used to refuse it, on the stated
 * grounds that the arithmetic had several defensible answers — apportioning each
 * line's share of what was *paid*, cumulatively, is the one answer.
 */
test("one line of a sale is refunded for its own share", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const cashBefore = await balance("1000");

  const ticket = await ring(owner, 3);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 3000,
  });

  const can = await json<{
    lines: {
      lineId: string;
      name: string;
      quantity: number;
      perUnitCents: number;
      wholeLineCents: number;
      madeAlready: boolean;
    }[];
    remainingCents: number;
  }>(await call(`/api/pos/tickets/${ticket.id}/refundable`, owner));

  // Asserted, so a route that answered with nothing could not pass as "no
  // lines to refund" — which is how this feature would be unreachable and look
  // finished.
  expect(can.lines.length).toBeGreaterThan(0);
  expect(can.remainingCents).toBe(3000);
  const line = can.lines[0];
  if (!line) throw new Error("no refundable line");
  expect(line.quantity).toBe(3);
  expect(line.perUnitCents).toBe(1000);
  expect(line.wholeLineCents).toBe(3000);

  const done = await json<{
    refundedCents: number;
    remainingCents: number;
    line?: { name: string; quantity: number };
    restocked: boolean;
  }>(
    await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
      reason: "one came back",
      lineId: line.lineId,
      quantity: 1,
    }),
  );
  expect(done.refundedCents).toBe(1000);
  expect(done.remainingCents).toBe(2000);
  expect(done.line?.quantity).toBe(1);
  expect(await balance("1000")).toBe(cashBefore + 2000);
  await booksBalance();

  // And the route follows: two left, two thousand still refundable.
  const after = await json<{
    lines: { quantity: number }[];
    refundedCents: number;
    remainingCents: number;
  }>(await call(`/api/pos/tickets/${ticket.id}/refundable`, owner));
  expect(after.refundedCents).toBe(1000);
  expect(after.remainingCents).toBe(2000);
});

/** More of a line than the sale has is refused, with the count in it. */
test("refunding more of a line than was sold is refused", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const ticket = await ring(owner, 2);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 2000,
  });
  const can = await json<{ lines: { lineId: string }[] }>(
    await call(`/api/pos/tickets/${ticket.id}/refundable`, owner),
  );
  const lineId = can.lines[0]?.lineId;
  if (!lineId) throw new Error("no refundable line");

  const res = await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
    reason: "all of them and more",
    lineId,
    quantity: 5,
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("2 of those");
});

/** A line that is not on the sale is said to be so, rather than guessed at. */
test("a line from another sale is refused", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const ticket = await ring(owner, 1);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 1000,
  });
  const res = await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
    reason: "wrong line",
    lineId: crypto.randomUUID(),
  });
  expect(res.status).toBe(404);
});

/**
 * Food the kitchen made does not go back on the shelf.
 *
 * The reference's rule for a void of something in preparation, applied to a
 * refund: the food is gone, and pretending otherwise is how stock walks out of
 * a business. The till is the only part of the product that knows, because it is
 * the only part that records having told a kitchen anything.
 */
test("a refunded line goes back on the shelf unless the kitchen made it", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });

  // Rung, sent to the kitchen, paid for.
  const made = await ring(owner, 1);
  const fired = await call(`/api/pos/tickets/${made.id}/fire`, owner, {});
  expect(fired.status).toBe(200);
  await call(`/api/pos/tickets/${made.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 1000,
  });

  const madeLines = await json<{
    lines: { lineId: string; madeAlready: boolean }[];
  }>(await call(`/api/pos/tickets/${made.id}/refundable`, owner));
  expect(madeLines.lines[0]?.madeAlready).toBe(true);

  const back = await json<{ restocked: boolean }>(
    await call(`/api/pos/tickets/${made.id}/refund`, owner, {
      reason: "sent back",
      lineId: madeLines.lines[0]?.lineId,
    }),
  );
  expect(back.restocked).toBe(false);

  /*
   * And goods the kitchen never heard of go back.
   *
   * A *counter* sale, not a takeaway one, and that is the whole distinction
   * rather than a detail of the fixture. A takeaway type fires to the kitchen,
   * and tendering fires whatever is outstanding — so by the time any sale on a
   * kitchen type is closed and refundable, it has been made. Which is correct:
   * the question "was this cooked?" separates food from goods, and a retail
   * counter type never fires anything.
   *
   * The first version of this used a takeaway for both halves and found them
   * both "already made", which was the right answer to a test asking the wrong
   * thing.
   */
  const madeOf = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", owner, {
      orderType: "counter",
      terminalId: "T1",
    }),
  );
  const never = madeOf.ticket;
  await call(`/api/pos/tickets/${never.id}/lines`, owner, {
    productId,
    variantId,
    quantity: 1,
  });
  await call(`/api/pos/tickets/${never.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 1000,
  });
  const neverLines = await json<{
    lines: { lineId: string; madeAlready: boolean }[];
  }>(await call(`/api/pos/tickets/${never.id}/refundable`, owner));
  expect(neverLines.lines[0]?.madeAlready).toBe(false);

  const shelf = await json<{ restocked: boolean }>(
    await call(`/api/pos/tickets/${never.id}/refund`, owner, {
      reason: "changed their mind",
      lineId: neverLines.lines[0]?.lineId,
    }),
  );
  expect(shelf.restocked).toBe(true);
  await booksBalance();
});

/** The counter is looking at the item; it can overrule the guess either way. */
test("the counter can overrule the restock either way", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const ticket = await ring(owner, 1);
  await call(`/api/pos/tickets/${ticket.id}/fire`, owner, {});
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 1000,
  });
  const can = await json<{ lines: { lineId: string }[] }>(
    await call(`/api/pos/tickets/${ticket.id}/refundable`, owner),
  );

  // Made, so the guess is "do not put it back" — and a sealed bag handed back
  // goes on the shelf whatever the kitchen was told.
  const forced = await json<{ restocked: boolean }>(
    await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
      reason: "sealed, unopened",
      lineId: can.lines[0]?.lineId,
      restock: true,
    }),
  );
  expect(forced.restocked).toBe(true);
});

/**
 * Every unit of a discounted sale, one at a time, finishes it exactly.
 *
 * The case that caught a bug I had just written. Each line's share was rounded
 * on its own, so three units of 1000 on a sale paid at 2500 came out 833 each
 * and summed to 2499 — a penny short. The sale then never reached "fully
 * refunded", and the discount and the rounding, which reverse only on the
 * refund that finishes it, never reversed at all. The books would have kept a
 * giveaway on a sale that no longer existed, for ever, off by the whole
 * discount rather than by the penny that caused it.
 *
 * So a share is a cumulative allocation and the caller differences two of them:
 * the shares of a line sum to the line, and the lines sum to the sale, by
 * construction. The same rule this module already applies to the drawer's share
 * and to the relief.
 */
test("refunding a discounted sale unit by unit finishes it to the penny", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const cashBefore = await balance("1000");
  const givenBefore = await balance("4100");
  const incomeBefore = await balance("4000");

  // 3000 of goods, 500 off, 2500 handed over — a division that does not divide.
  const ticket = await ring(owner, 3);
  await call(`/api/pos/tickets/${ticket.id}/discount`, owner, {
    amountCents: 500,
    reason: "loyalty",
  });
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 2500,
  });
  expect(await balance("1000")).toBe(cashBefore + 2500);

  const can = await json<{ lines: { lineId: string; quantity: number }[] }>(
    await call(`/api/pos/tickets/${ticket.id}/refundable`, owner),
  );
  const lineId = can.lines[0]?.lineId;
  if (!lineId) throw new Error("no refundable line");
  expect(can.lines[0]?.quantity).toBe(3);

  let handedBack = 0;
  for (let i = 0; i < 3; i++) {
    const part = await json<{
      refundedCents: number;
      remainingCents: number;
    }>(
      await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
        reason: "one at a time",
        lineId,
        quantity: 1,
      }),
    );
    handedBack += part.refundedCents;
  }

  // 2500, not 2499. The penny is the whole point.
  expect(handedBack).toBe(2500);

  // And because it reached the end, everything reversed: the discount too.
  expect(await balance("1000")).toBe(cashBefore);
  expect(await balance("4100")).toBe(givenBefore);
  expect(await balance("4000")).toBe(incomeBefore);
  await booksBalance();

  // Nothing left, and the line is no longer offered.
  const after = await json<{ lines: unknown[]; remainingCents: number }>(
    await call(`/api/pos/tickets/${ticket.id}/refundable`, owner),
  );
  expect(after.remainingCents).toBe(0);
  expect(after.lines).toHaveLength(0);
});

/**
 * Three separate lines, refunded one line at a time, finish the sale exactly.
 *
 * This is the case the cross-line offset exists for, and the one my first test
 * could not see. Three of *one* product consolidate into a single line, and a
 * single line's shares are exact however they are rounded — the caller
 * differences two cumulative reads, so the rounding cancels.
 *
 * Three *different* products are three lines, and each line's share has to
 * start where the previous one ended. Rounded independently they come out 833,
 * 833, 833 on a sale paid at 2500: a penny short, so the sale never reaches
 * fully refunded, and the discount and rounding that reverse only on the last
 * refund never reverse at all. Off by the whole discount because of one penny.
 *
 * Proved by putting the independent rounding back and watching this go red.
 */
test("three lines refunded one by one finish a discounted sale exactly", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
  const cashBefore = await balance("1000");
  const givenBefore = await balance("4100");

  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", owner, {
      orderType: "takeaway",
      terminalId: "T1",
    }),
  );
  const id = ticket.ticket.id;
  // One of each: three lines of 1000, which is 3000 of goods.
  for (const one of [{ productId, variantId }, ...extras]) {
    await call(`/api/pos/tickets/${id}/lines`, owner, {
      ...one,
      quantity: 1,
    });
  }
  await call(`/api/pos/tickets/${id}/discount`, owner, {
    amountCents: 500,
    reason: "loyalty",
  });
  await call(`/api/pos/tickets/${id}/tender`, owner, {
    method: "cash",
    tenderedCents: 2500,
  });
  expect(await balance("1000")).toBe(cashBefore + 2500);

  const can = await json<{ lines: { lineId: string }[] }>(
    await call(`/api/pos/tickets/${id}/refundable`, owner),
  );
  expect(can.lines).toHaveLength(3);

  let handedBack = 0;
  for (const line of can.lines) {
    const part = await json<{ refundedCents: number }>(
      await call(`/api/pos/tickets/${id}/refund`, owner, {
        reason: "all three back",
        lineId: line.lineId,
      }),
    );
    handedBack += part.refundedCents;
  }

  // 2500 across three lines that do not divide into it.
  expect(handedBack).toBe(2500);
  expect(await balance("1000")).toBe(cashBefore);
  // And the discount came back, which only happens on the refund that finishes
  // the sale — so this assertion is the penny's consequence.
  expect(await balance("4100")).toBe(givenBefore);
  await booksBalance();
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";

/**
 * A sale at a counter is a Shop order, and the till only adds what a counter
 * knows.
 *
 * This is the claim the whole plugin rests on, so it is tested against the real
 * Shop rather than a stand-in: a real catalogue, real prices, the real basket
 * and the real stock arithmetic. If a till sale were priced by our own
 * arithmetic instead of Shop's, the two would agree today and disagree the week
 * somebody changed one of them — which is the entire reason there is no second
 * product table.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

// Both modules on one app, which is how they run: a plugin and its host.
const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let headers: Headers;
let productId: string;
let variantId: string;
let userId: string;
/** The two milks `milkGroup` builds, named so a lookup is an id, not a maybe. */
type Milk = "Whole" | "Oat";
let choices: Record<Milk, string>;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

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
    email: `pos-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Till ${suffix}`, slug: `till-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  // A flat white, through Shop's own route: this is the menu.
  const made = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Flat white", priceCents: 320 }),
  });
  const body = await json<{
    product: { id: string };
    variant: { id: string };
  }>(made);
  productId = body.product.id;
  variantId = body.variant.id;
  await app.request(`http://localhost/api/shop/products/${productId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });

  /*
   * One group, made once.
   *
   * Made per test it attached a second and a third to the same product, each
   * demanding a choice — so a line answering the group the test knew about was
   * refused for the ones it did not. The fixture was wrong and the refusal was
   * right, which took a moment to see.
   */
  ({ choices } = await milkGroup(1, 1));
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

/** A group of choices attached to the coffee. */
async function milkGroup(min: number, max: number | null) {
  const group = await json<{ group: { id: string } }>(
    await app.request("http://localhost/api/pos/modifier-groups", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Milk", minChoices: min, maxChoices: max }),
    }),
  );
  const groupId = group.group.id;

  const choices = {} as Record<Milk, string>;
  for (const [name, priceCents] of [
    ["Whole", 0],
    ["Oat", 50],
  ] as const satisfies readonly (readonly [Milk, number])[]) {
    const made = await json<{ modifier: { id: string } }>(
      await app.request(
        `http://localhost/api/pos/modifier-groups/${groupId}/modifiers`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ name, priceCents }),
        },
      ),
    );
    choices[name] = made.modifier.id;
  }

  await app.request(
    `http://localhost/api/pos/products/${productId}/modifier-groups`,
    { method: "POST", headers, body: JSON.stringify({ groupId }) },
  );
  return { groupId, choices };
}

/** What a choice costs right now, since an earlier test reprices one. */
async function priceOf(modifierId: string): Promise<number> {
  const seen = await json<{
    groups: { modifiers: { id: string; priceCents: number }[] }[];
  }>(
    await app.request("http://localhost/api/pos/modifier-groups", { headers }),
  );
  for (const group of seen.groups) {
    const found = group.modifiers.find((m) => m.id === modifierId);
    if (found) return found.priceCents;
  }
  throw new Error("that choice is not on the menu");
}

async function openTicket() {
  const made = await json<{ ticket: { id: string; number: string } }>(
    await app.request("http://localhost/api/pos/tickets", {
      method: "POST",
      headers,
      body: JSON.stringify({ orderType: "takeaway", terminalId: "T1" }),
    }),
  );
  return made.ticket;
}

test("ringing an item puts it in a real Shop basket, at Shop's price", async () => {
  const ticket = await openTicket();
  const res = await app.request(
    `http://localhost/api/pos/tickets/${ticket.id}/lines`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        productId,
        variantId,
        quantity: 2,
        // Milk is a forced group, so a coffee without one is refused — which
        // the test below is about. Here the choice is made and the line lands.
        modifiers: [{ modifierId: choices.Whole }],
      }),
    },
  );
  expect(res.status).toBe(200);

  const body = await json<{
    line: { quantity: number; unitPriceCents: number };
    totals: { totalCents: number };
  }>(res);

  // Shop's price, not one this module worked out for itself.
  expect(body.line.unitPriceCents).toBe(320);
  expect(body.line.quantity).toBe(2);
  expect(body.totals.totalCents).toBe(640);

  // And it is genuinely Shop's basket, not a shape that resembles one.
  const [row] = await db
    .select()
    .from(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  void row;
  const stored = await json<{ ticket: { checkoutToken: string | null } }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  expect(stored.ticket.checkoutToken).toBeTruthy();
});

/**
 * The property the kitchen depends on.
 *
 * A forced group is the till's one chance to ask. Past it, the order is on a
 * screen in a kitchen and somebody has to walk back out and find the customer.
 */
test("a required choice stops the line before anything is written", async () => {
  const ticket = await openTicket();

  const refused = await app.request(
    `http://localhost/api/pos/tickets/${ticket.id}/lines`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ productId, variantId, quantity: 1 }),
    },
  );
  expect(refused.status).toBe(400);
  expect(await json<{ error: string; problems: string[] }>(refused)).toEqual({
    error: "Milk: choose one",
    problems: ["Milk: choose one"],
  });

  // Nothing was rung up, and no basket was opened for a line that never landed.
  const after = await json<{
    ticket: { checkoutToken: string | null };
    lines: unknown[];
  }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  expect(after.ticket.checkoutToken).toBeNull();
  expect(after.lines).toHaveLength(0);
});

test("a choice is stored beside the line, priced as it was at the time", async () => {
  const ticket = await openTicket();

  await app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      productId,
      variantId,
      quantity: 1,
      modifiers: [{ modifierId: choices.Oat }],
    }),
  });

  const view = await json<{
    lines: { modifiers: { name: string; priceCents: number }[] }[];
  }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  expect(view.lines[0]?.modifiers).toEqual([
    expect.objectContaining({ name: "Oat", priceCents: 50 }),
  ]);
});

/**
 * Renaming the menu must not rewrite what somebody already bought.
 *
 * Shop takes this view of an order line and the till has to take it of a
 * choice, or a receipt stops saying what it said.
 */
test("renaming a modifier does not change a ticket already rung", async () => {
  const ticket = await openTicket();

  await app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      productId,
      variantId,
      quantity: 1,
      modifiers: [{ modifierId: choices.Oat, multiplierPct: 200 }],
    }),
  });

  // The business renames it on the menu afterwards.
  const { modifiers } = await import("./schema");
  await db
    .update(modifiers)
    .set({ name: "Oat milk (barista)", priceCents: 90 })
    .where(eq(modifiers.id, choices.Oat));

  const view = await json<{
    lines: { modifiers: { name: string; priceCents: number }[] }[];
  }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  // "Extra Oat" at twice fifty, as it was rung. Not the new name, not 180.
  expect(view.lines[0]?.modifiers[0]?.name).toBe("Extra Oat");
  expect(view.lines[0]?.modifiers[0]?.priceCents).toBe(100);
});

/**
 * The whole point, in one test: **money taken at a counter reaches the books
 * the same way money taken on a website does.**
 *
 * Not "a similar entry" and not "an entry we also post" — the same function,
 * the same accounts, the same balance check. If a till had its own path to the
 * ledger there would be two of everything to keep right, and a day when a
 * business's takings depend on which door the customer came through.
 */
test("a cash sale becomes a paid Shop order and a balanced journal entry", async () => {
  const ticket = await openTicket();
  await app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      productId,
      variantId,
      quantity: 2,
      modifiers: [{ modifierId: choices.Whole }],
    }),
  });

  const res = await app.request(
    `http://localhost/api/pos/tickets/${ticket.id}/tender`,
    {
      method: "POST",
      headers,
      // A tenner for two coffees.
      body: JSON.stringify({ method: "cash", tenderedCents: 1000 }),
    },
  );
  expect(res.status).toBe(200);

  const body = await json<{
    order: { id: string; number: string; totalCents: number };
    changeCents: number;
  }>(res);
  expect(body.order.totalCents).toBe(640);
  // Worked out here rather than in somebody's head at the end of a long shift.
  expect(body.changeCents).toBe(360);

  // A real Shop order, paid.
  const { shopOrders } = await import("@sentrello/mod-shop/schema-sales");
  const [order] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, body.order.id));
  /*
   * Fulfilled, not merely paid, and in one action.
   *
   * A website sale is paid today and packed tomorrow, so the two are separate
   * states. At a counter they are the same moment: the customer pays and walks
   * out holding it.
   */
  expect(order?.status).toBe("fulfilled");
  expect(order?.fulfillmentStatus).toBe("fulfilled");
  expect(order?.paidAt).not.toBeNull();

  // And the ledger entry, balanced, from the same posting a web sale uses.
  const lines = await db
    .select()
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.source, `shop-order:${body.order.id}`));
  expect(lines.length).toBeGreaterThan(0);
  const debits = lines.reduce((n, l) => n + l.journal_lines.debitCents, 0);
  const credits = lines.reduce((n, l) => n + l.journal_lines.creditCents, 0);
  expect(debits).toBe(640);
  expect(debits).toBe(credits);

  // The ticket is closed and points at what it became.
  const after = await json<{ ticket: { status: string; orderId: string } }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  expect(after.ticket.status).toBe("closed");
  expect(after.ticket.orderId).toBe(body.order.id);
});

test("a till cannot take less than the total, and the ticket stays open", async () => {
  const ticket = await openTicket();
  await app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      productId,
      variantId,
      quantity: 1,
      modifiers: [{ modifierId: choices.Whole }],
    }),
  });

  const short = await app.request(
    `http://localhost/api/pos/tickets/${ticket.id}/tender`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ method: "cash", tenderedCents: 100 }),
    },
  );
  expect(short.status).toBe(400);

  // Still open, so the sale can be finished with the rest of the money rather
  // than started again.
  const after = await json<{ ticket: { status: string } }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  expect(after.ticket.status).toBe("open");
});

/**
 * The property offline rests on: **sending the same thing twice does it once.**
 *
 * A till that loses its network keeps selling and queues what it did. When the
 * network returns the queue is sent, and a queue can be sent twice — a retry, a
 * reconnect halfway through, an operator pressing send again because nothing
 * appeared to happen. Charging a customer twice for one coffee is the worst
 * thing this module can do, and it is the failure a naive queue produces on its
 * first bad afternoon.
 */
test("replaying a line adds it once", async () => {
  const ticket = await openTicket();
  const send = () =>
    app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        productId,
        variantId,
        quantity: 1,
        modifiers: [{ modifierId: choices.Whole }],
        // The terminal's own name for this change, chosen before it was sent —
        // which is the point: a reply lost on the way back is otherwise
        // indistinguishable from a request that never arrived.
        operationId: `op-${ticket.id}-1`,
      }),
    });

  const first = await json<{ totals: { totalCents: number } }>(await send());
  expect(first.totals.totalCents).toBe(320);

  const again = await json<{
    totals: { totalCents: number };
    replayed: boolean;
  }>(await send());
  // The same answer, and said to be a replay so a draining queue can tell what
  // it changed from what it had already changed.
  expect(again.totals.totalCents).toBe(320);
  expect(again.replayed).toBe(true);

  // And the basket really does hold one coffee, not two.
  const view = await json<{ lines: { quantity: number }[] }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  expect(view.lines).toHaveLength(1);
  expect(view.lines[0]?.quantity).toBe(1);
});

test("replaying a tender takes the money once", async () => {
  const ticket = await openTicket();
  await app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      productId,
      variantId,
      quantity: 1,
      modifiers: [{ modifierId: choices.Whole }],
    }),
  });

  const send = () =>
    app.request(`http://localhost/api/pos/tickets/${ticket.id}/tender`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        method: "cash",
        tenderedCents: 500,
        operationId: `op-${ticket.id}-pay`,
      }),
    });

  const paid = await json<{
    order: { id: string; number: string };
    changeCents: number;
  }>(await send());
  expect(paid.changeCents).toBe(180);

  const again = await json<{
    order: { id: string; number: string };
    changeCents: number;
    replayed: boolean;
  }>(await send());

  /*
   * The same order and the same change, verbatim. A second answer that was
   * merely correct — a new order number, a recomputed figure — leaves somebody
   * at a counter holding two answers and no way to know which one the customer
   * was given.
   */
  expect(again.order.id).toBe(paid.order.id);
  expect(again.order.number).toBe(paid.order.number);
  expect(again.changeCents).toBe(paid.changeCents);
  expect(again.replayed).toBe(true);

  // One order, one journal entry, one lot of stock.
  const lines = await db
    .select()
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.source, `shop-order:${paid.order.id}`));
  const debits = lines.reduce((n, l) => n + l.journal_lines.debitCents, 0);
  expect(debits).toBe(320);
});

test("without a name, a till that is online is not made to invent one", async () => {
  /*
   * An operator pressing buttons in front of a person cannot replay anything —
   * there is no queue between the press and the answer. Demanding a name from
   * that till would be ceremony for its own sake, so two ordinary requests are
   * two lines, exactly as somebody tapping twice expects.
   */
  const ticket = await openTicket();
  const ring = () =>
    app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        productId,
        variantId,
        quantity: 1,
        modifiers: [{ modifierId: choices.Whole }],
      }),
    });
  await ring();
  await ring();

  const view = await json<{ lines: { quantity: number }[] }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  // One line, quantity two: `setLine` sets, and the till asks for what is there
  // plus one. Two taps, two coffees.
  expect(view.lines[0]?.quantity).toBe(2);
});

/**
 * The replay that arrives after the ticket has been paid for.
 *
 * This is the ordinary case after an outage, not an edge one, and it is the one
 * the first attempt got wrong. A tender closes its ticket; the queue drains and
 * sends it again; a status check in front of the once-only wrapper refuses it
 * for being closed, and the till concludes the sale failed — when it had
 * already succeeded.
 *
 * So the guards live inside the wrapper. A replay is recognised before anything
 * asks what state the ticket is in.
 */
test("a tender replayed after the ticket closed is still answered, not refused", async () => {
  const ticket = await openTicket();
  await app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      productId,
      variantId,
      quantity: 1,
      modifiers: [{ modifierId: choices.Whole }],
    }),
  });

  const body = JSON.stringify({
    method: "cash",
    tenderedCents: 320,
    operationId: `op-${ticket.id}-late`,
  });
  const first = await app.request(
    `http://localhost/api/pos/tickets/${ticket.id}/tender`,
    { method: "POST", headers, body },
  );
  expect(first.status).toBe(200);

  // The ticket is closed now. The queue does not know that.
  const late = await app.request(
    `http://localhost/api/pos/tickets/${ticket.id}/tender`,
    { method: "POST", headers, body },
  );
  expect(late.status).toBe(200);
  const answered = await json<{ replayed: boolean; changeCents: number }>(late);
  expect(answered.replayed).toBe(true);
  expect(answered.changeCents).toBe(0);
});

/**
 * A question with nothing to answer it.
 *
 * The order somebody naturally works in is: make the question, attach it to a
 * product, then add the choices. Between the second and third steps the till
 * is asked to display a question with no buttons — and if that question demands
 * an answer, every sale of that product stops with no explanation.
 *
 * That is not hypothetical. It is the first thing that happened when James used
 * the screen: a question called "how many", attached, no choices, and a till
 * that would not ring anything up and would not say why.
 */
test("a forced question with no choices says so instead of blocking silently", async () => {
  const empty = await json<{ group: { id: string } }>(
    await app.request("http://localhost/api/pos/modifier-groups", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "How many", minChoices: 1 }),
    }),
  );

  // Attaching it is refused while it is unanswerable, which is where somebody
  // is still looking at the thing they just made.
  const attach = await app.request(
    `http://localhost/api/pos/products/${productId}/modifier-groups`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ groupId: empty.group.id }),
    },
  );
  expect(attach.status).toBe(409);
  expect(await attach.text()).toContain("add the choices");
});

test("a question can be renamed and deleted", async () => {
  const made = await json<{ group: { id: string } }>(
    await app.request("http://localhost/api/pos/modifier-groups", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Typo", minChoices: 0 }),
    }),
  );

  const renamed = await json<{ group: { name: string } }>(
    await app.request(
      `http://localhost/api/pos/modifier-groups/${made.group.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ name: "Sugar" }),
      },
    ),
  );
  expect(renamed.group.name).toBe("Sugar");

  const gone = await app.request(
    `http://localhost/api/pos/modifier-groups/${made.group.id}`,
    { method: "DELETE", headers },
  );
  expect(gone.status).toBe(200);

  // A screen that only creates fills up with mistakes nobody can clear.
  const list = await json<{ groups: { id: string }[] }>(
    await app.request("http://localhost/api/pos/modifier-groups", { headers }),
  );
  expect(list.groups.some((g) => g.id === made.group.id)).toBe(false);
});

/**
 * A counter hands the goods over, so the shelf is one lighter.
 *
 * Placing an order only *claims* stock — right for a warehouse, where the thing
 * sits on a shelf until somebody packs a parcel, and wrong for a counter, where
 * the customer is already walking out with it. Left unfulfilled the claim never
 * cleared: on-hand stayed at what it was, available stayed at nothing, and a
 * shop with four candles on the shelf had a report saying eight and no way to
 * reconcile the two. That was the bug, found by a shop that could not sell its
 * ninth candle when it had eight.
 */
test("a counter sale takes the goods off the shelf, not just off the list", async () => {
  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(
    await app.request("http://localhost/api/shop/products", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Beeswax candle", priceCents: 1450 }),
    }),
  );
  await app.request(`http://localhost/api/shop/products/${made.product.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });

  const houses = await json<{ warehouses: { id: string }[] }>(
    await app.request("http://localhost/api/shop/warehouses", { headers }),
  );
  const warehouse = houses.warehouses[0];
  if (!warehouse)
    throw new Error("a shop starts with somewhere to keep things");
  await app.request(
    `http://localhost/api/shop/warehouses/${warehouse.id}/stock`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ variantId: made.variant.id, quantity: 3 }),
    },
  );

  const ticket = await openTicket();
  await app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      productId: made.product.id,
      variantId: made.variant.id,
      quantity: 1,
    }),
  });
  const res = await app.request(
    `http://localhost/api/pos/tickets/${ticket.id}/tender`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ method: "cash", tenderedCents: 1500 }),
    },
  );
  expect(res.status).toBe(200);

  // Read the way the business reads it, through the stock screen's own route.
  const after = await json<{
    stock: {
      variantId: string;
      quantity: number;
      allocated: number;
      available: number;
    }[];
  }>(
    await app.request(
      `http://localhost/api/shop/warehouses/${warehouse.id}/stock`,
      { headers },
    ),
  );
  const left = after.stock.find((row) => row.variantId === made.variant.id);
  // Two on the shelf and two sellable. Allocated is back to nothing, because
  // nothing is owed to anybody: the customer took theirs with them.
  expect(left?.quantity).toBe(2);
  expect(left?.allocated).toBe(0);
  expect(left?.available).toBe(2);
});

/**
 * The shop was giving oat milk away.
 *
 * A choice with a price on it showed as "Oat +0.50" on the till, was written
 * against the line, was reported separately so a business could see what its
 * extras earn — and was never added to what the customer paid. Everything about
 * it worked except the money.
 */
test("a choice with a price on it is actually charged", async () => {
  const ticket = await openTicket();
  const res = await app.request(
    `http://localhost/api/pos/tickets/${ticket.id}/lines`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        productId,
        variantId,
        quantity: 1,
        modifiers: [{ modifierId: choices.Oat }],
      }),
    },
  );
  expect(res.status).toBe(200);

  // 3.20 for the coffee and whatever the oat costs by now — an earlier test
  // renames and reprices it, and reading the menu is what a till does anyway.
  const oat = await priceOf(choices.Oat);
  const body = await json<{ totals: { totalCents: number } }>(res);
  expect(oat).toBeGreaterThan(0);
  expect(body.totals.totalCents).toBe(320 + oat);

  const paid = await json<{ order: { totalCents: number } }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}/tender`, {
      method: "POST",
      headers,
      body: JSON.stringify({ method: "cash", tenderedCents: 1000 }),
    }),
  );
  // And it survives all the way to the order, which is the only figure that
  // ever reaches the books.
  expect(paid.order.totalCents).toBe(320 + oat);
});

/**
 * Two of the same drink, made two different ways.
 *
 * The basket held one line per product, so the second flat white made the first
 * one a quantity of two — and the choices, which are stored against the line,
 * were rewritten by whichever was rung up second. One customer got the other's
 * drink, and the shop charged for neither's milk.
 */
test("two of the same drink made differently are two lines", async () => {
  const ticket = await openTicket();
  const ring = (modifierId: string) =>
    app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        productId,
        variantId,
        quantity: 1,
        modifiers: [{ modifierId }],
      }),
    });

  const first = await json<{ line: { id: string } }>(await ring(choices.Oat));
  const second = await json<{ line: { id: string } }>(
    await ring(choices.Whole),
  );
  expect(second.line.id).not.toBe(first.line.id);

  const view = await json<{
    ticket: { id: string };
    lines: {
      id: string;
      quantity: number;
      modifiers: { modifierId: string }[];
    }[];
  }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  expect(view.lines.length).toBe(2);
  // Each keeps its own answer. This is the half that made a wrong drink rather
  // than only a wrong price.
  const ids = view.lines
    .map((l) => l.modifiers.map((m) => m.modifierId).join(""))
    .sort();
  expect(ids).toEqual([choices.Oat, choices.Whole].sort());

  // Two coffees and whatever the oat costs.
  const paid = await json<{ order: { totalCents: number } }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}/tender`, {
      method: "POST",
      headers,
      body: JSON.stringify({ method: "cash", tenderedCents: 1000 }),
    }),
  );
  expect(paid.order.totalCents).toBe(640 + (await priceOf(choices.Oat)));
});

/** Ringing the same thing the same way twice is two of it, not two lines. */
test("the same drink made the same way is one line of two", async () => {
  const ticket = await openTicket();
  for (let i = 0; i < 2; i++) {
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        productId,
        variantId,
        quantity: 1,
        modifiers: [{ modifierId: choices.Oat }],
      }),
    });
  }
  const view = await json<{ lines: { quantity: number }[] }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  expect(view.lines.length).toBe(1);
  expect(view.lines[0]?.quantity).toBe(2);
});

/**
 * A refusal at the till says how many, and the same refusal on a website does not.
 *
 * The wording is shared with the storefront, where a count tells a competitor
 * what the business turns over. Somebody standing at the counter works here, and
 * "only two free to sell" is the difference between checking the stock room and
 * apologising to a queue.
 */
test("the till is told how many are free, and a shopper is not", async () => {
  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(
    await app.request("http://localhost/api/shop/products", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Last two brownies", priceCents: 340 }),
    }),
  );
  await app.request(`http://localhost/api/shop/products/${made.product.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });
  const houses = await json<{ warehouses: { id: string }[] }>(
    await app.request("http://localhost/api/shop/warehouses", { headers }),
  );
  const warehouse = houses.warehouses[0];
  if (!warehouse)
    throw new Error("a shop starts with somewhere to keep things");
  await app.request(
    `http://localhost/api/shop/warehouses/${warehouse.id}/stock`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ variantId: made.variant.id, quantity: 2 }),
    },
  );

  const ticket = await openTicket();
  const refused = await app.request(
    `http://localhost/api/pos/tickets/${ticket.id}/lines`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        productId: made.product.id,
        variantId: made.variant.id,
        quantity: 5,
      }),
    },
  );
  expect(refused.status).toBe(400);
  const said = await json<{ error: string }>(refused);
  expect(said.error).toBe("only 2 free to sell");
  // The wording a shopper gets is asserted where it belongs, beside the
  // storefront: see mod-shop's own "a shopper is never told the count".
});

/**
 * A terminal that names its own ticket, which is what makes selling through an
 * outage possible at all.
 *
 * A till with no connection still opens tickets and rings things onto them. Each
 * queued change names the ticket it belongs to, and it cannot name an id the
 * server chose, because the server was not there to choose one.
 */
test("a terminal may name its own ticket, and naming it twice opens one", async () => {
  const mine = crypto.randomUUID();
  const first = await app.request("http://localhost/api/pos/tickets", {
    method: "POST",
    headers,
    body: JSON.stringify({ id: mine, orderType: "takeaway", terminalId: "T9" }),
  });
  expect(first.status).toBe(201);
  const opened = await json<{ ticket: { id: string; number: string } }>(first);
  expect(opened.ticket.id).toBe(mine);

  // A queue sent twice sends this first, both times. The answer is the ticket,
  // not a refusal — the lines behind it in the queue have to be able to follow.
  const again = await app.request("http://localhost/api/pos/tickets", {
    method: "POST",
    headers,
    body: JSON.stringify({ id: mine, orderType: "takeaway", terminalId: "T9" }),
  });
  expect(again.status).toBe(200);
  const second = await json<{ ticket: { id: string; number: string } }>(again);
  expect(second.ticket.id).toBe(mine);
  expect(second.ticket.number).toBe(opened.ticket.number);

  // And the queued line lands on it.
  const line = await app.request(
    `http://localhost/api/pos/tickets/${mine}/lines`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        productId,
        variantId,
        quantity: 1,
        modifiers: [{ modifierId: choices.Whole }],
        operationId: crypto.randomUUID(),
      }),
    },
  );
  expect(line.status).toBe(200);
});

/** Anything that is not a uuid is ignored, so an older terminal is unaffected. */
test("a name that is not a uuid is ignored rather than refused", async () => {
  const made = await app.request("http://localhost/api/pos/tickets", {
    method: "POST",
    headers,
    body: JSON.stringify({ id: "../../etc/passwd", orderType: "takeaway" }),
  });
  expect(made.status).toBe(201);
  const opened = await json<{ ticket: { id: string } }>(made);
  expect(opened.ticket.id).not.toBe("../../etc/passwd");
});

/**
 * The same name for a different thing is a mistake, not a retry.
 *
 * `once` exists so a queue draining after an outage cannot charge twice, and
 * its one weakness was trusting the name completely: a terminal that reused an
 * operation id for something else got the *first* request's answer back and was
 * told it worked. One coffee replies to a round of ten, nothing is rung, and
 * the screen says it succeeded — which is the exact failure the mechanism
 * exists to prevent, arriving through the mechanism itself.
 *
 * So the name carries a fingerprint of what it was used for, and a reuse is
 * refused with a sentence somebody at a counter can act on. 409, not 500:
 * a till reads a 500 as "the server is broken", queues it, and sends it again
 * for ever.
 */
test("one operation id used for two different things is refused", async () => {
  const ticket = await openTicket();
  const name = `op-${ticket.id}-reused`;
  const ring = (quantity: number) =>
    app.request(`http://localhost/api/pos/tickets/${ticket.id}/lines`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        productId,
        variantId,
        quantity,
        modifiers: [{ modifierId: choices.Whole }],
        operationId: name,
      }),
    });

  const one = await ring(1);
  expect(one.status).toBe(200);
  const first = await json<{ totals: { totalCents: number } }>(one);

  // The same name, a round of ten. The old behaviour answered 200 with the
  // single coffee's total and rang nothing.
  const ten = await ring(10);
  expect(ten.status).toBe(409);
  expect((await json<{ error: string }>(ten)).error).toContain(
    "already used for something else",
  );

  // And the sale is untouched: one coffee, not eleven and not ten.
  const view = await json<{ totals: { totalCents: number } | null }>(
    await app.request(`http://localhost/api/pos/tickets/${ticket.id}`, {
      headers,
    }),
  );
  expect(view.totals?.totalCents).toBe(first.totals.totalCents);

  // An honest retry of the first request still replays, which is the whole
  // reason the mechanism is there.
  const retry = await ring(1);
  expect(retry.status).toBe(200);
  expect((await json<{ replayed: boolean }>(retry)).replayed).toBe(true);
});

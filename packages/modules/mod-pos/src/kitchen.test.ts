import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { asc, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { lineFires, ticketLineModifiers } from "./schema";

/**
 * Sending to the kitchen, and sending only what is new.
 *
 * Every test here exists because the obvious implementation gets it wrong. A
 * boolean per line reprints four coffees when two were added. A deleted row
 * loses a cancellation nobody was told about. A split bill rings the kitchen
 * once per payer. The reference work's warning is that a kitchen which is sent
 * the whole ticket twice stops reading the printer, and these are the four
 * ways that happens.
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
let secondProductId: string;
let secondVariantId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const get = (path: string) =>
  app.request(`http://localhost${path}`, { headers });
const post = (path: string, body: unknown = {}) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

async function aProduct(name: string, priceCents: number) {
  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(await post("/api/shop/products", { name, priceCents }));
  await app.request(`http://localhost/api/shop/products/${made.product.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });
  return made;
}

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
    email: `kitchen-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Kitchen ${suffix}`, slug: `kitchen-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  const first = await aProduct("Flat white", 350);
  productId = first.product.id;
  variantId = first.variant.id;
  const second = await aProduct("Toastie", 575);
  secondProductId = second.product.id;
  secondVariantId = second.variant.id;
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

interface Fire {
  id: string;
  lineId: string;
  round: number;
  quantity: number;
  name: string;
  note: string | null;
  readyAt: string | null;
  servedAt: string | null;
}

/**
 * A ticket served a way that goes to a kitchen, and is sent before it is paid.
 *
 * Eat in, not takeaway: takeaway is money first, and its kitchen hears about
 * it when it is paid for — pressing Send before then is refused.
 */
async function aTicket(): Promise<string> {
  const made = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1", orderType: "eat_in" }),
  );
  return made.ticket.id;
}

const ring = (
  ticketId: string,
  product: string,
  variant: string,
  quantity: number,
  extra: Record<string, unknown> = {},
) =>
  post(`/api/pos/tickets/${ticketId}/lines`, {
    productId: product,
    variantId: variant,
    quantity,
    ...extra,
  });

const fire = (ticketId: string) => post(`/api/pos/tickets/${ticketId}/fire`);

/**
 * What the kitchen has been told, read from the table.
 *
 * There is no route for it: the till shows what is outstanding and the pass
 * shows what is cooking, so the history between them has no screen and the
 * reachability sweep deleted the route that had no caller. These tests are
 * about the rows, so they read the rows.
 */
async function sent(ticketId: string) {
  const rounds = await db
    .select()
    .from(lineFires)
    .where(eq(lineFires.ticketId, ticketId))
    .orderBy(asc(lineFires.round), asc(lineFires.firedAt));
  const fired = new Map<string, number>();
  for (const row of rounds) {
    fired.set(row.lineId, (fired.get(row.lineId) ?? 0) + row.quantity);
  }
  return { rounds, fired: Object.fromEntries(fired) };
}

/**
 * The property the whole feature rests on.
 *
 * Four coffees rung as two then two is one line of four, because a counter type
 * consolidates. A `printedToKitchen` boolean says "already sent" after the
 * first two and two customers wait for drinks nobody is making.
 */
test("a second send takes only what was added since the first", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 2);

  const first = await json<{ chit: Fire[] }>(await fire(ticketId));
  expect(first.chit).toHaveLength(1);
  expect(first.chit[0]?.quantity).toBe(2);
  expect(first.chit[0]?.round).toBe(1);
  expect(first.chit[0]?.name).toBe("Flat white");

  await ring(ticketId, productId, variantId, 2);
  const second = await json<{ chit: Fire[] }>(await fire(ticketId));
  expect(second.chit).toHaveLength(1);
  expect(second.chit[0]?.quantity).toBe(2);
  expect(second.chit[0]?.round).toBe(2);

  // Four in all, in two rounds, never six.
  const seen = await sent(ticketId);
  expect(seen.rounds.map((r) => r.quantity)).toEqual([2, 2]);
  expect(Object.values(seen.fired)).toEqual([4]);
});

/** Pressing Send with nothing new is somebody checking, not an error. */
test("sending twice with nothing added writes nothing and does not fail", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 1);
  await fire(ticketId);

  const again = await fire(ticketId);
  expect(again.status).toBe(200);
  const body = await json<{ chit: Fire[] }>(again);
  expect(body.chit).toHaveLength(0);
  expect((await sent(ticketId)).rounds).toHaveLength(1);
});

/**
 * Course firing, which is the point of rounds and costs one integer.
 *
 * Starters rung and sent, mains rung and sent. Two chits in the order they were
 * asked for, and no `course` entity anywhere.
 */
test("a second course is its own round, in the order it was asked for", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 1);
  await fire(ticketId);
  await ring(ticketId, secondProductId, secondVariantId, 1);
  await fire(ticketId);

  const seen = await sent(ticketId);
  expect(seen.rounds.map((r) => [r.round, r.name])).toEqual([
    [1, "Flat white"],
    [2, "Toastie"],
  ]);
});

/**
 * A sale the kitchen has is still open, and the status must not say otherwise.
 *
 * The first version of this feature wrote `sent` onto the ticket, because the
 * column's own comment had promised that word for a year. It broke ringing
 * another item, voiding a line and taking the money in one afternoon: all three
 * ask whether the ticket is `open`. This is the test that would have caught it.
 */
test("firing leaves the sale open, and everything that follows still works", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 1);
  await fire(ticketId);

  const after = await json<{ ticket: { status: string } }>(
    await get(`/api/pos/tickets/${ticketId}`),
  );
  expect(after.ticket.status).toBe("open");

  // The three things a fired ticket must still be able to do.
  expect(
    (await ring(ticketId, secondProductId, secondVariantId, 1)).status,
  ).toBe(200);
  const chit = await json<{ chit: Fire[] }>(await fire(ticketId));
  expect(
    (
      await post(`/api/pos/tickets/${ticketId}/void`, {
        lineId: chit.chit[0]?.lineId,
        quantity: 1,
        reason: "wrong one",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await post(`/api/pos/tickets/${ticketId}/tender`, {
        method: "cash",
        tenderedCents: 1000,
      })
    ).status,
  ).toBe(200);
});

/** What the chef has to read goes with it. */
test("the choices and the note ride on the chit", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 1, { note: "no sugar" });
  const chit = await json<{ chit: Fire[] }>(await fire(ticketId));
  expect(chit.chit[0]?.note).toBe("no sugar");
});

/**
 * The one a deleted row loses.
 *
 * Cutting a line the kitchen already has is the moment this matters most:
 * somebody is part way through cooking it. A negative row says "cancel one",
 * and the fact that it was rung, sent and pulled survives — which is exactly
 * the sequence worth being able to count per member of staff.
 */
test("voiding something already sent tells the kitchen rather than deleting it", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 2);
  const chit = await json<{ chit: Fire[] }>(await fire(ticketId));
  const lineId = chit.chit[0]?.lineId ?? "";

  const voided = await post(`/api/pos/tickets/${ticketId}/void`, {
    lineId,
    quantity: 1,
    reason: "sent back",
  });
  expect(voided.status).toBe(200);

  const seen = await sent(ticketId);
  expect(seen.rounds.map((r) => r.quantity)).toEqual([2, -1]);
  // One left with the kitchen, and the positive row untouched.
  expect(seen.fired[lineId]).toBe(1);
  // A cancellation has one thing to do with it, which is see it.
  expect(seen.rounds[1]?.servedAt).not.toBeNull();
  expect(seen.rounds[1]?.name).toBe("Flat white");
});

/**
 * And the half the kitchen never heard about pulls nothing.
 *
 * Four rung, two sent, two voided: the two being cancelled are the two nobody
 * was ever told to cook, so there is nothing to recall.
 */
test("voiding what was never sent recalls nothing", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 2);
  const chit = await json<{ chit: Fire[] }>(await fire(ticketId));
  const lineId = chit.chit[0]?.lineId ?? "";
  await ring(ticketId, productId, variantId, 2);

  await post(`/api/pos/tickets/${ticketId}/void`, {
    lineId,
    quantity: 2,
    reason: "changed their mind",
  });

  const seen = await sent(ticketId);
  expect(seen.rounds.map((r) => r.quantity)).toEqual([2]);
  expect(seen.fired[lineId]).toBe(2);
});

/** A whole sale voided takes everything back off the pass. */
test("voiding a whole sale recalls everything it had sent", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 1);
  await ring(ticketId, secondProductId, secondVariantId, 2);
  await fire(ticketId);

  await post(`/api/pos/tickets/${ticketId}/void`, { reason: "walked out" });

  const seen = await sent(ticketId);
  expect(seen.rounds.filter((r) => r.quantity < 0)).toHaveLength(2);
  expect(Object.values(seen.fired)).toEqual([0, 0]);
});

/**
 * A counter has no Send button, and should not need one.
 *
 * Paying for a coffee at a till is ordering the coffee. Two buttons for one
 * sale is how a queue backs up.
 */
test("tendering fires whatever the kitchen has not been told", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 1);
  const paid = await post(`/api/pos/tickets/${ticketId}/tender`, {
    method: "cash",
    tenderedCents: 1000,
  });
  expect(paid.status).toBe(200);

  const seen = await sent(ticketId);
  expect(seen.rounds).toHaveLength(1);
  expect(seen.rounds[0]?.quantity).toBe(1);
});

/**
 * The chit survives the basket becoming an order.
 *
 * Fired while the ticket was open, so the row pointed at a basket line — and
 * placing the order gives every line a new id. The choices already followed;
 * the chits were nearly left behind, because the loop that moved them named one
 * table and there are now two. What they have to agree with is each other: a
 * receipt and a chit describing the same line of the same sale.
 */
test("a chit fired before payment follows the line onto the order", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 1, { note: "to follow" });
  const chit = await json<{ chit: Fire[] }>(await fire(ticketId));
  const basketLineId = chit.chit[0]?.lineId ?? "";

  await post(`/api/pos/tickets/${ticketId}/tender`, {
    method: "cash",
    tenderedCents: 1000,
  });

  const fires = await db
    .select()
    .from(lineFires)
    .where(eq(lineFires.ticketId, ticketId));
  const chosen = await db
    .select()
    .from(ticketLineModifiers)
    .where(eq(ticketLineModifiers.ticketId, ticketId));

  expect(fires).toHaveLength(1);
  // It moved, and it moved to where the receipt's own line is.
  expect(fires[0]?.lineId).not.toBe(basketLineId);
  expect(fires[0]?.lineId).toBe(chosen[0]?.lineId);
  // And tender must not fire what was already fired.
  expect(fires[0]?.round).toBe(1);
});

/** A way of serving that has no kitchen is told so, rather than sending food nowhere. */
test("a counter sale that does not fire to a kitchen refuses to fire", async () => {
  const made = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1", orderType: "counter" }),
  );
  await ring(made.ticket.id, productId, variantId, 1);
  const res = await fire(made.ticket.id);
  expect(res.status).toBe(409);
});

/**
 * The pass, grouped the way a chef works: a chit at a time.
 *
 * And `served` clears it, because a list that keeps what has gone out is a list
 * nobody reads by Friday.
 */
test("the pass shows what is cooking and loses it once it is out", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 1);
  await ring(ticketId, secondProductId, secondVariantId, 1);
  await fire(ticketId);

  const pass = await json<{
    chits: Array<{ ticketId: string; round: number; lines: Fire[] }>;
    tickets: Array<{ id: string; number: string }>;
  }>(await get("/api/pos/pass"));
  const mine = pass.chits.filter((chit) => chit.ticketId === ticketId);
  expect(mine).toHaveLength(1);
  expect(mine[0]?.lines).toHaveLength(2);
  expect(pass.tickets.some((t) => t.id === ticketId)).toBe(true);

  for (const line of mine[0]?.lines ?? []) {
    await post(`/api/pos/pass/${line.id}/served`);
  }

  const after = await json<{ chits: Array<{ ticketId: string }> }>(
    await get("/api/pos/pass"),
  );
  expect(after.chits.some((chit) => chit.ticketId === ticketId)).toBe(false);
});

/**
 * A stage already stamped stays stamped.
 *
 * What the timestamps are for is answering how long something took, and a chef
 * pressing Ready twice must not restart the clock. Answered rather than
 * refused: a 404 for a chit somebody is looking at is worse than a shrug.
 */
test("marking a stage twice keeps the first time", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 1);
  const chit = await json<{ chit: Fire[] }>(await fire(ticketId));
  const fireId = chit.chit[0]?.id ?? "";

  const first = await json<{ fire: Fire }>(
    await post(`/api/pos/pass/${fireId}/ready`),
  );
  const second = await json<{ fire: Fire; already?: boolean }>(
    await post(`/api/pos/pass/${fireId}/ready`),
  );
  expect(second.already).toBe(true);
  expect(second.fire.readyAt).toBe(first.fire.readyAt);

  // A name every object inherits is not a stage.
  const inherited = await post(`/api/pos/pass/${fireId}/constructor`);
  expect(inherited.status).toBe(400);
});

/** A split bill is one kitchen order, however many people pay for it. */
test("ten people paying one bill ring the kitchen once", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 2);

  const split = await json<{ parts: Array<{ id: string }> }>(
    await post(`/api/pos/tickets/${ticketId}/split`, { ways: 2 }),
  );
  for (const part of split.parts) {
    await post(`/api/pos/tickets/${ticketId}/tender`, {
      method: "cash",
      tenderedCents: 1000,
      partId: part.id,
    });
  }

  const seen = await sent(ticketId);
  expect(seen.rounds).toHaveLength(1);
  expect(seen.rounds[0]?.quantity).toBe(2);
});

/**
 * Cancelling and voiding are different acts, and the control is the point.
 *
 * Taking off something nobody has started is a keystroke. Taking off something
 * a chef is part way through is a plate of food off the business, and it is the
 * oldest trick at a counter: ring it, let the kitchen make it, take the money,
 * void it once the customer has gone. Gating the second and not the first is
 * the best single control in either reference — and it was unbuildable until
 * something recorded having told a kitchen anything.
 */
test("a counter may cancel what was never sent and not void what was", async () => {
  const ticketId = await aTicket();
  await ring(ticketId, productId, variantId, 2);

  // Unsent: a counter's own, no manager anywhere.
  const unsent = await post(`/api/pos/tickets/${ticketId}/void`, {
    lineId: (
      await json<{ lines: Array<{ id: string }> }>(
        await get(`/api/pos/tickets/${ticketId}`),
      )
    ).lines[0]?.id,
    quantity: 1,
    reason: "rang it twice",
  });
  expect(unsent.status).toBe(200);

  // Now send what is left, and try the same thing.
  const chit = await json<{ chit: Fire[] }>(await fire(ticketId));
  const lineId = chit.chit[0]?.lineId ?? "";

  const madeIt = await post(`/api/pos/tickets/${ticketId}/void`, {
    lineId,
    quantity: 1,
    reason: "sent back",
  });
  /*
   * This suite signs in as the owner, who holds `pos:refund`, so the void is
   * allowed — and the row records whose authority it took. A counter without
   * that permission is refused, which `controls.test.ts` covers with a role
   * that has one and not the other.
   */
  expect(madeIt.status).toBe(200);
  const body = await json<{ void: { approvedBy: string | null } }>(madeIt);
  expect(body.void.approvedBy).not.toBeNull();
});

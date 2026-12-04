import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import { closeShift } from "./cashup";
import posModule from "./index";
import * as posSchema from "./schema";

/**
 * The cash-up, blind, and the Z that survives it.
 *
 * Three things that only mean anything together. A variance with no name
 * against it is the shop's problem rather than somebody's; a count that shows
 * the expectation first can be made to balance by anybody who can read; and a
 * closure that exists only on the screen it was read on is not a closure at
 * all — it is the document an inspector asks for, in every market this product
 * is sold into.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let owner: Headers;
let counterId: string;
let counter: Headers;
let productId: string;
let variantId: string;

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
    email: `cashup-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Ada the owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = signUp.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Cash up ${suffix}`, slug: `cashup-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: owner,
  });

  await auth.api.createOrgRole({
    body: {
      organizationId: orgId,
      role: `counter-${suffix}`,
      permission: { dashboard: ["read"], pos: ["read", "sell", "void"] },
    },
    headers: owner,
  });
  const second = await signUpAsOwner({
    email: `till-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Bo on the counter",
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
      name: `Bun ${suffix}`,
      priceCents: 500,
    }),
  );
  productId = made.product.id;
  variantId = made.variant.id;
  await app.request(`http://localhost/api/shop/products/${productId}`, {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({ status: "published" }),
  });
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

/** Open a till for this person on this terminal. */
async function openDrawer(headers: Headers, floatCents: number) {
  const { drawer } = await json<{ drawer: { id: string } }>(
    await call("/api/pos/drawers", headers, {
      openingFloatCents: floatCents,
      terminalId: "T1",
    }),
  );
  return drawer.id;
}

/** Sell `howMany` buns for cash, exact money. */
async function sell(headers: Headers, howMany = 1) {
  const { ticket } = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", headers, {
      orderType: "takeaway",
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
  await call(`/api/pos/tickets/${ticket.id}/tender`, headers, {
    method: "cash",
    tenderedCents: howMany * 500,
  });
  return ticket;
}

interface Closure {
  zNumber: number;
  userName: string;
  closedByName: string;
  varianceCents: number;
  expectedCents: number;
  countedCents: number;
  cashSalesCents: number;
  openingFloatCents: number;
  terminalId: string | null;
  summary: {
    staff: { userId: string; name: string; cashSalesCents: number }[];
    corrections: { kind: string; reason: string; performedBy: string }[];
  };
}

async function close(headers: Headers, drawerId: string, countedCents: number) {
  return json<{ closure: Closure; varianceCents: number }>(
    await call(`/api/pos/drawers/${drawerId}/close`, headers, { countedCents }),
  );
}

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

async function booksBalance() {
  const rows = (await db.execute(
    sql`select sum(jl.debit_cents)::int as debits, sum(jl.credit_cents)::int as credits
        from journal_lines jl join journal_entries je on je.id = jl.entry_id
        where je.organization_id = ${orgId}`,
  )) as unknown as { debits: number; credits: number }[];
  expect(rows[0]?.debits ?? 0).toBe(rows[0]?.credits ?? 0);
}

test("two people on one till each carry their own takings", async () => {
  const hers = await openDrawer(owner, 5000);
  const his = await openDrawer(counter, 2000);

  await sell(owner, 1); // 5.00
  await sell(counter, 3); // 15.00

  const mine = await json<{
    cashUp: {
      terminalId: string;
      userId: string;
      cashSalesCents: number;
      salesCount: number;
      staff: { userId: string; name: string; cashSalesCents: number }[];
    };
  }>(await call(`/api/pos/drawers/${hers}/cash-up`, owner));
  const theirs = await json<{
    cashUp: {
      terminalId: string;
      userId: string;
      cashSalesCents: number;
      staff: { userId: string; name: string; cashSalesCents: number }[];
    };
  }>(await call(`/api/pos/drawers/${his}/cash-up`, owner));

  // The same till, two shifts, and a shortfall on either has a name on it.
  expect(mine.cashUp.terminalId).toBe("T1");
  expect(theirs.cashUp.terminalId).toBe("T1");
  expect(mine.cashUp.cashSalesCents).toBe(500);
  expect(theirs.cashUp.cashSalesCents).toBe(1500);
  expect(mine.cashUp.staff[0]?.name).toBe("Ada the owner");
  expect(theirs.cashUp.staff[0]?.name).toBe("Bo on the counter");

  await close(owner, hers, 5500);
  await close(counter, his, 3500);
  await booksBalance();
});

test("the person counting is not shown what the till expects", async () => {
  // Opening answers without the float, like every other blind read of it.
  const opened = await json<{ drawer: Record<string, unknown> }>(
    await call("/api/pos/drawers", counter, {
      openingFloatCents: 1000,
      terminalId: "T1",
    }),
  );
  expect(opened.drawer.id).toBeString();
  expect(opened.drawer.openingFloatCents).toBeUndefined();
  const theirs = opened.drawer.id as string;

  // And asking to open it again mid-shift does not read it back either.
  const again = await call("/api/pos/drawers", counter, {
    openingFloatCents: 0,
  });
  expect(again.status).toBe(409);
  const refused = await json<{ drawer: Record<string, unknown> }>(again);
  expect(refused.drawer.id).toBe(theirs);
  expect(refused.drawer.openingFloatCents).toBeUndefined();
  await sell(counter, 2);

  const blind = await json<{
    blind: boolean;
    expectedCents: number | null;
    drawer: Record<string, unknown>;
    events: { kind: string }[];
  }>(await call("/api/pos/drawers/current", counter));

  /*
   * The whole control, in three assertions. The till used to print "should be
   * in the drawer: £20.00" directly above the box where this person types what
   * they counted.
   */
  expect(blind.blind).toBe(true);
  expect(blind.expectedCents).toBeNull();
  expect(blind.drawer.openingFloatCents).toBeUndefined();
  // Not even the raw movements to add up: only what they paid out themselves.
  expect(blind.events.some((e) => e.kind === "sale")).toBe(false);

  // Nor can they take the X read that would tell them.
  const x = await call(`/api/pos/drawers/${theirs}/cash-up`, counter);
  expect(x.status).toBe(403);

  // A manager sees it, which is what an X report is.
  const seen = await json<{ cashUp: { expectedCents: number } }>(
    await call(`/api/pos/drawers/${theirs}/cash-up`, owner),
  );
  expect(seen.cashUp.expectedCents).toBe(2000);

  /*
   * And closing it is blind all the way out, the restaurant convention. The
   * counter is told the shift is closed and under which Z, and never what the
   * till expected or by how much they were out — that is the supervisor's
   * conversation, and it is written down against the shift either way.
   */
  const closing = await call(`/api/pos/drawers/${theirs}/close`, counter, {
    countedCents: 1950,
  });
  expect(closing.status).toBe(200);
  const done = await json<Record<string, unknown>>(closing);
  expect(done.blind).toBe(true);
  expect(JSON.stringify(done)).not.toMatch(/expected|variance|cashUp/i);
  const z = (done.closure as { zNumber: number }).zNumber;

  const read = await json<{ closure: Closure }>(
    await call(`/api/pos/closures/${z}`, owner),
  );
  expect(read.closure.expectedCents).toBe(2000);
  expect(read.closure.varianceCents).toBe(-50);
});

/**
 * Somebody else's drawer is a supervisor's to count.
 *
 * A counter can close their own and nobody else's; the person holding the
 * Till Supervisors policy's extra permission can close anybody's and is told
 * the difference, because explaining it is their job.
 */
test("only a supervisor counts somebody else's drawer, and sees the difference", async () => {
  const hers = await openDrawer(owner, 1000);
  await sell(owner, 1);

  const theirsToTry = await call(`/api/pos/drawers/${hers}/close`, counter, {
    countedCents: 1500,
  });
  expect(theirsToTry.status).toBe(403);
  // Nor may they list the drawers open on other tills.
  expect((await call("/api/pos/drawers", counter)).status).toBe(403);

  // And a payout does not hand them the new expectation either.
  const mine = await openDrawer(counter, 1000);
  await sell(counter, 1);
  const paid = await json<{ expectedCents: number | null }>(
    await call("/api/pos/drawers/movement", counter, {
      kind: "payout",
      amountCents: 100,
      note: "milk",
    }),
  );
  expect(paid.expectedCents).toBeNull();
  const tooMuch = await json<{ error: string }>(
    await call("/api/pos/drawers/movement", counter, {
      kind: "payout",
      amountCents: 99_999,
      note: "everything",
    }),
  );
  expect(tooMuch.error).not.toMatch(/\d/);

  // The owner supervises: closes the counter's drawer and is told the gap.
  const counted = await json<{ expectedCents: number; varianceCents: number }>(
    await call(`/api/pos/drawers/${mine}/close`, owner, { countedCents: 1300 }),
  );
  expect(counted.expectedCents).toBe(1400);
  expect(counted.varianceCents).toBe(-100);
  await close(owner, hers, 1500);
});

test("a shortfall, a surplus and an exact count are each written down", async () => {
  const shortBefore = await balance("6910");

  const a = await openDrawer(owner, 1000);
  await sell(owner, 1);
  const short = await close(owner, a, 1000); // expected 1500

  const b = await openDrawer(owner, 1000);
  await sell(owner, 1);
  const over = await close(owner, b, 1750);

  const c = await openDrawer(owner, 1000);
  await sell(owner, 1);
  const exact = await close(owner, c, 1500);

  expect(short.closure.varianceCents).toBe(-500);
  expect(over.closure.varianceCents).toBe(250);
  expect(exact.closure.varianceCents).toBe(0);

  // Persisted, all three, with the count and the expectation beside each other.
  for (const done of [short, over, exact]) {
    const [row] = (await db.execute(
      sql`select counted_cents, expected_cents, variance_cents
          from pos.closures
          where organization_id = ${orgId} and z_number = ${done.closure.zNumber}`,
    )) as unknown as {
      counted_cents: number;
      expected_cents: number;
      variance_cents: number;
    }[];
    expect(row?.counted_cents).toBe(done.closure.countedCents);
    expect(row?.variance_cents).toBe(done.closure.varianceCents);
  }

  /*
   * And the difference reaches the books.
   *
   * Every sale already debited Cash for what it took, so five pounds missing
   * from a box leaves the ledger claiming five pounds that is not in the
   * building. Five short and two-fifty over is two-fifty of net loss.
   */
  expect(await balance("6910")).toBe(shortBefore + 250);
  await booksBalance();
});

test("a shift cannot be counted twice", async () => {
  const drawerId = await openDrawer(owner, 0);
  await sell(owner, 1);
  await close(owner, drawerId, 500);
  const again = await call(`/api/pos/drawers/${drawerId}/close`, owner, {
    countedCents: 500,
  });
  expect(again.status).toBe(409);
});

test("every correction is on the Z, one by one, and it reads the next day", async () => {
  const drawerId = await openDrawer(counter, 0);

  const { ticket } = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", counter, {
      orderType: "takeaway",
      terminalId: "T1",
    }),
  );
  await call(`/api/pos/tickets/${ticket.id}/lines`, counter, {
    productId,
    variantId,
    quantity: 1,
  });
  const view = await json<{ lines: { id: string }[] }>(
    await call(`/api/pos/tickets/${ticket.id}`, counter),
  );
  await call(`/api/pos/tickets/${ticket.id}/void`, counter, {
    lineId: view.lines[0]?.id,
    reason: "dropped it",
  });

  await sell(counter, 2); // 10.00

  const closed = await close(counter, drawerId, 1000);
  const z = closed.closure.zNumber;

  // Read back out of the database rather than off the reply: a closure that
  // exists only on the screen it was read on is not a closure.
  const later = await json<{ closure: Closure }>(
    await call(`/api/pos/closures/${z}`, owner),
  );
  expect(later.closure.zNumber).toBe(z);
  expect(later.closure.cashSalesCents).toBe(1000);
  expect(later.closure.summary.corrections).toHaveLength(1);
  expect(later.closure.summary.corrections[0]).toMatchObject({
    kind: "void",
    reason: "dropped it",
    performedBy: counterId,
  });
  expect(later.closure.summary.staff[0]?.name).toBe("Bo on the counter");

  /*
   * And it says who counted it, by name.
   *
   * `closedBy` says of itself that it is "who counted it, which is not always
   * the same person", and it is what makes a Z reading evidence: a drawer short
   * by forty is a different conversation depending on whether whoever worked it
   * also counted it. Both routes returned the raw row, so the ids were on the
   * screen and no reader could do anything with them.
   */
  expect(later.closure.closedByName).toBe("Bo on the counter");
  expect(later.closure.userName).toBe("Bo on the counter");

  // And it is a manager's document. The person it is about cannot edit or
  // re-read it at will.
  const nosy = await call(`/api/pos/closures/${z}`, counter);
  expect(nosy.status).toBe(403);
});

test("the Z numbers run without a gap", async () => {
  const rows = (await db.execute(
    sql`select z_number from pos.closures
        where organization_id = ${orgId} order by z_number`,
  )) as unknown as { z_number: number }[];
  expect(rows.length).toBeGreaterThan(4);
  rows.forEach((row, i) => {
    // 1, 2, 3… A gap in a Z sequence is the first thing anybody looking for a
    // missing day looks for.
    expect(row.z_number).toBe(i + 1);
  });
});

/**
 * A void of food the kitchen had already made is a different event.
 *
 * Both are voids — nothing was sold, nobody paid, and the books never hear
 * about either — but one cost the business a plate of food and the other cost
 * it a keystroke. Until the till could send an order it had no way to tell them
 * apart, so the Z said "four voids" and left a manager to guess. The signal is
 * the kitchen's own: a recall is a negative `pos.line_fires` row, written for
 * exactly the quantity somebody had been told to make.
 *
 * A count and not a figure, on purpose: the void's `amountCents` is what the
 * customer would have been charged, and calling that waste overstates it by the
 * whole margin.
 */
test("the Z separates a void the kitchen made from one it never heard of", async () => {
  /*
   * The manager control is off for this case, deliberately.
   *
   * Voiding something the kitchen has already made needs `pos:refund` by
   * default, and this file's counter holds `pos:void` and not that — correctly,
   * and `controls.test.ts` is where that is asserted. What is being measured
   * here is the Z's arithmetic and its attribution, which wants both voids
   * against the same drawer and the same person. A manager voiding on somebody
   * else's shift carries their own drawer, which is a different question.
   */
  await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({ voidMadeNeedsManager: false }),
  });

  const drawerId = await openDrawer(counter, 0);

  // Rung, sent, and then cut: the kitchen was part way through it. Eaten in,
  // because a takeaway is not sent until it is paid for.
  const made = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", counter, {
      orderType: "eat_in",
      terminalId: "T1",
    }),
  );
  await call(`/api/pos/tickets/${made.ticket.id}/lines`, counter, {
    productId,
    variantId,
    quantity: 2,
  });
  const chit = await json<{ chit: { lineId: string }[] }>(
    await call(`/api/pos/tickets/${made.ticket.id}/fire`, counter, {}),
  );
  await call(`/api/pos/tickets/${made.ticket.id}/void`, counter, {
    lineId: chit.chit[0]?.lineId,
    quantity: 1,
    reason: "sent back",
  });

  // Rung and cut before anybody was told. The same void, and no food lost.
  const never = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", counter, {
      orderType: "takeaway",
      terminalId: "T1",
    }),
  );
  await call(`/api/pos/tickets/${never.ticket.id}/lines`, counter, {
    productId,
    variantId,
    quantity: 1,
  });
  await call(`/api/pos/tickets/${never.ticket.id}/void`, counter, {
    reason: "rang it twice",
  });

  const cashUp = await json<{
    cashUp: {
      staff: { userId: string; voidCount: number; wasteCount: number }[];
    };
  }>(await call(`/api/pos/drawers/${drawerId}/cash-up`, owner));
  const theirs = cashUp.cashUp.staff.find((s) => s.userId === counterId);

  // Two voids, and only one of them took food off the pass.
  expect(theirs?.voidCount).toBe(2);
  expect(theirs?.wasteCount).toBe(1);

  // Put it back, so nothing after this runs against a shop with it off.
  await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({ voidMadeNeedsManager: true }),
  });
});

test("a close the books refuse leaves the shift open, and a second close posts nothing", async () => {
  const drawerId = await openDrawer(owner, 0);
  await sell(owner, 1);
  const [drawer] = await db
    .select()
    .from(posSchema.drawers)
    .where(eq(posSchema.drawers.id, drawerId));
  if (!drawer) throw new Error("the drawer was not opened");
  const entries = async () =>
    (
      (await db.execute(
        sql`select count(*)::int as n from journal_entries
            where organization_id = ${orgId}
              and source = ${`pos-closure:${drawerId}`}`,
      )) as unknown as { n: number }[]
    )[0]?.n ?? 0;

  /*
   * The variance cannot be posted, so the shift must not close either. Done
   * in two steps, the drawer said closed and the shortfall never reached the
   * books, and nothing would ever count it again to put it there.
   */
  await db
    .insert(schema.ledgerSettings)
    .values({ organizationId: orgId, closedThrough: new Date() })
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: new Date() },
    });
  try {
    await expect(closeShift(orgId, drawer, 400, ownerId)).rejects.toThrow();
  } finally {
    await db
      .update(schema.ledgerSettings)
      .set({ closedThrough: null })
      .where(eq(schema.ledgerSettings.organizationId, orgId));
  }
  const [still] = await db
    .select({ status: posSchema.drawers.status })
    .from(posSchema.drawers)
    .where(eq(posSchema.drawers.id, drawerId));
  expect(still?.status).toBe("open");
  expect(await entries()).toBe(0);

  // Open again, it closes and posts once. The same stale row counted a second
  // time — a retry, or a colleague at the same moment — posts nothing.
  const first = await closeShift(orgId, drawer, 400, ownerId);
  expect("closure" in first).toBe(true);
  const second = await closeShift(orgId, drawer, 400, ownerId);
  expect("error" in second).toBe(true);
  expect(await entries()).toBe(1);
  await booksBalance();
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { settings as posSettings, tipShares, tips } from "./schema";

/**
 * A tip on a card, which is money the business owes somebody.
 *
 * The bug these are written against is an accounting one and it was silent:
 * `pos.card_payments.tip_cents` recorded the figure and nothing read it, so the
 * machine took the bill *and* the tip while the books posted only the bill. The
 * acquirer then settled the pair into the bank, every day, and the difference
 * had no entry anywhere to explain it.
 *
 * So what is asserted here is the ledger as much as the table: the tip lands in
 * a liability, the liability clears when somebody is handed the money, and the
 * drawer the cash came out of is short by it.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let serverId: string;
let owner: Headers;
let server: Headers;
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

  const up = await signUpAsOwner({
    email: `tips-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = up.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Tips ${suffix}`, slug: `tips-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: owner,
  });

  /*
   * A second person, on a counter shift with no `pos:manage`.
   *
   * The whole point of a tip belonging to a person is that it is not the
   * manager's, so a test with one account in it cannot see the difference — and
   * the permission split is half of what is being asserted: a server may see
   * their own tips and must not be able to enumerate the floor's.
   */
  await auth.api.createOrgRole({
    body: {
      organizationId: orgId,
      role: `counter-${suffix}`,
      permission: { dashboard: ["read"], pos: ["read", "sell"] },
    },
    headers: owner,
  });
  const them = await signUpAsOwner({
    email: `tips-server-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Sam",
  });
  const theirCookie = them.headers.get("set-cookie");
  if (!theirCookie) throw new Error("sign-up returned no session cookie");
  serverId = them.response.user.id;
  server = new Headers({
    cookie: theirCookie,
    "content-type": "application/json",
  });
  const added = await auth.api.addMember({
    body: { userId: serverId, role: "customer", organizationId: orgId },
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
    headers: server,
  });

  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(await call("/api/shop/products", owner, { name: "Bun", priceCents: 250 }));
  productId = made.product.id;
  variantId = made.variant.id;
  await app.request(`http://localhost/api/shop/products/${productId}`, {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({ status: "published" }),
  });
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  for (const id of [ownerId, serverId]) {
    await db.delete(schema.session).where(eq(schema.session.userId, id));
    await db.delete(schema.account).where(eq(schema.account.userId, id));
    await db.delete(schema.user).where(eq(schema.user.id, id));
  }
});

/** Ring one bun on a card and type in what the slip said. */
async function sellWithTip(headers: Headers, tipCents: number) {
  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", headers, { terminalId: "T1" }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, headers, {
    productId,
    variantId,
    quantity: 1,
  });
  const res = await call(
    `/api/pos/tickets/${ticket.ticket.id}/tender`,
    headers,
    {
      method: "card",
      card: { reference: `ch_${crypto.randomUUID().slice(0, 12)}`, tipCents },
    },
  );
  return { ticketId: ticket.ticket.id, res };
}

/**
 * What one account is standing at, across everything posted so far.
 *
 * The same query the rest of this module's ledger tests use, and read as a net
 * debit — so a liability going up shows as a negative number, which is what the
 * cases below assert against.
 */
async function balanceOf(code: string): Promise<number> {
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
 * The invariant behind all of it.
 *
 * Not that the entry just posted balances — `postJournalEntry` throws if one
 * does not — but that the whole of this business's books still do after a tip
 * has been taken and handed over.
 */
async function booksBalance() {
  const rows = (await db.execute(
    sql`select sum(jl.debit_cents)::int as debits,
               sum(jl.credit_cents)::int as credits
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        where je.organization_id = ${orgId}`,
  )) as unknown as { debits: number; credits: number }[];
  expect(rows[0]?.debits ?? 0).toBe(rows[0]?.credits ?? 0);
}

/**
 * The shares in force, set whether or not this business has ever saved any.
 *
 * An `update` against a row that is not there changes nothing and reports
 * success, so the first version of these tests silently tested the fallback
 * twice. A business has no POS settings row until it opens the screen, which is
 * most businesses on their first evening.
 */
const useShares = (
  shares: { to: "server" | "bar" | "kitchen" | "house"; bp: number }[],
) =>
  db
    .insert(posSettings)
    .values({ organizationId: orgId, tipShares: shares })
    .onConflictDoUpdate({
      target: posSettings.organizationId,
      set: { tipShares: shares },
    });

const rowsFor = (ticketId: string) =>
  db
    .select()
    .from(tips)
    .where(and(eq(tips.organizationId, orgId), eq(tips.ticketId, ticketId)));

/** The divisions of a ticket's tip, which is where settlement lives. */
const sharesFor = (ticketId: string) =>
  db
    .select({
      paidTo: tipShares.paidTo,
      userId: tipShares.userId,
      amountCents: tipShares.amountCents,
      paidAt: tipShares.paidAt,
      paidBy: tipShares.paidBy,
      paidDrawerId: tipShares.paidDrawerId,
    })
    .from(tipShares)
    .innerJoin(tips, eq(tips.id, tipShares.tipId))
    .where(and(eq(tips.organizationId, orgId), eq(tips.ticketId, ticketId)));

/**
 * The hole this closes.
 *
 * Before: the machine took 300, the books posted 250, and nothing anywhere
 * accounted for the 50 the bank would settle.
 */
test("a tip on a card lands in a liability rather than nowhere", async () => {
  const before = await balanceOf("2210");
  const { ticketId, res } = await sellWithTip(owner, 50);
  expect(res.status).toBe(200);

  const [row] = await rowsFor(ticketId);
  expect(row?.amountCents).toBe(50);
  expect(row?.kind).toBe("charged");
  expect(row?.paidAt).toBeNull();

  // Credited to Tips Payable, so the balance moves the other way from an asset.
  expect(await balanceOf("2210")).toBe(before - 50);
  await booksBalance();
});

/** A sale with nothing added on the machine writes no tip at all. */
test("no tip on the slip leaves no row and no posting", async () => {
  const before = await balanceOf("2210");
  const { ticketId } = await sellWithTip(owner, 0);
  expect(await rowsFor(ticketId)).toHaveLength(0);
  expect(await balanceOf("2210")).toBe(before);
});

/**
 * It belongs to the person who served the table, not to the till.
 *
 * At a counter those are the same person; at a table they routinely are not,
 * and a tip credited to whoever happened to take the money is the whole problem
 * this table exists to fix.
 */
test("the tip belongs to whoever took the sale", async () => {
  const { ticketId } = await sellWithTip(server, 125);
  const [row] = await rowsFor(ticketId);
  expect(row?.userId).toBe(serverId);
});

/**
 * Paying it out clears the liability and lightens the drawer.
 *
 * A charged tip arrives through the bank, so handing it over in cash leaves the
 * box short against its own card takings. That is correct, and the drawer event
 * is what stops the count reporting it as a loss.
 */
test("paying a tip out clears the liability and the drawer knows", async () => {
  const { drawer } = await json<{ drawer: { id: string } }>(
    await call("/api/pos/drawers", owner, {
      openingFloatCents: 10_000,
      terminalId: "T1",
    }),
  );
  /*
   * What the box is expected to hold before any of this.
   *
   * Read through `cashUp`, which is the shape that route answers with — the
   * first version of this case read `expectedCents` off the top level, got
   * `undefined`, and the assertion at the end passed against zero by accident
   * because a card sale puts nothing in a drawer anyway.
   */
  const before = await json<{ cashUp: { expectedCents: number } }>(
    await call(`/api/pos/drawers/${drawer.id}/cash-up`, owner),
  );
  const expectedBefore = before.cashUp.expectedCents;

  const { ticketId } = await sellWithTip(server, 200);
  const [share] = await sharesFor(ticketId);
  expect(share?.paidAt).toBeNull();

  const owing = await json<{
    owed: { userId: string; amountCents: number }[];
  }>(await call("/api/pos/tips", owner));
  const theirs = owing.owed.find((o) => o.userId === serverId);
  if (!theirs) throw new Error("the server is owed nothing to pay out");
  // A real movement, not a figure that was always zero.
  expect(theirs.amountCents).toBeGreaterThanOrEqual(200);

  const payable = await balanceOf("2210");
  const paid = await json<{ paidCents: number }>(
    await call("/api/pos/tips/payout", owner, { userId: serverId }),
  );
  expect(paid.paidCents).toBe(theirs.amountCents);

  // The liability is gone, so the books no longer say the business owes it.
  expect(await balanceOf("2210")).toBe(payable + theirs.amountCents);
  await booksBalance();

  /*
   * Settled on the share, not on the tip.
   *
   * `pos.tips.paid_at` used to carry this, which made one tip one settlement:
   * paying the server marked the whole gratuity handed over and the bar's, the
   * kitchen's and the house's shares with it.
   */
  const [after] = await sharesFor(ticketId);
  expect(after?.paidAt).not.toBeNull();
  expect(after?.paidBy).toBe(ownerId);
  expect(after?.paidDrawerId).toBe(drawer.id);

  // And the box is lighter by exactly what was handed over.
  const cashUp = await json<{ cashUp: { expectedCents: number } }>(
    await call(`/api/pos/drawers/${drawer.id}/cash-up`, owner),
  );
  expect(cashUp.cashUp.expectedCents).toBe(expectedBefore - theirs.amountCents);
});

/**
 * Notes that are not in the box cannot be handed over.
 *
 * A tip payout from a drawer opened with no float took it below zero, and the
 * count then reported the shift short by money that was never there.
 */
test("a payout bigger than the drawer holds is refused, and pays nothing", async () => {
  const { drawer } = await json<{ drawer: { id: string } }>(
    await call("/api/pos/drawers", owner, {
      openingFloatCents: 10_000,
      terminalId: "T1",
    }),
  );
  const { cashUp } = await json<{ cashUp: { expectedCents: number } }>(
    await call(`/api/pos/drawers/${drawer.id}/cash-up`, owner),
  );
  // More than is in it, as a payout and as a drop.
  const over = await call("/api/pos/drawers/movement", owner, {
    kind: "payout",
    amountCents: cashUp.expectedCents + 1,
    note: "window cleaner",
  });
  expect(over.status).toBe(409);

  // Everything to the safe, then a card tip owed and nothing to pay it with.
  if (cashUp.expectedCents > 0) {
    const emptied = await call("/api/pos/drawers/movement", owner, {
      kind: "drop",
      amountCents: cashUp.expectedCents,
      note: "to the safe",
    });
    expect(emptied.status).toBe(200);
  }
  // The owner's own tip, so no later case finds a share it did not expect.
  const { ticketId } = await sellWithTip(owner, 150);
  const res = await call("/api/pos/tips/payout", owner, { userId: ownerId });
  expect(res.status).toBe(409);
  const [share] = await sharesFor(ticketId);
  expect(share?.paidAt).toBeNull();

  // Closed, or the next case opening a drawer is handed this empty one.
  const closed = await call(`/api/pos/drawers/${drawer.id}/close`, owner, {
    countedCents: 0,
  });
  expect(closed.status).toBe(200);
});

/**
 * Two payouts pressed together pay once.
 *
 * The shares were read as owed and then marked paid by id, so both requests
 * found them, both marked them and both took the cash out of the drawer.
 */
test("two payouts at once hand the tips over once", async () => {
  await call("/api/pos/drawers", owner, {
    openingFloatCents: 10_000,
    terminalId: "T1",
  });
  const owed = async () =>
    (
      await json<{ owed: { userId: string; amountCents: number }[] }>(
        await call("/api/pos/tips", owner),
      )
    ).owed.find((o) => o.userId === serverId)?.amountCents ?? 0;
  // Whatever an earlier case left is settled first, so this one is measured.
  if ((await owed()) > 0) {
    await call("/api/pos/tips/payout", owner, { userId: serverId });
  }
  await sellWithTip(server, 400);
  const due = await owed();
  expect(due).toBeGreaterThan(0);

  const payable = await balanceOf("2210");
  const answers = await Promise.all(
    Array.from({ length: 5 }, () =>
      call("/api/pos/tips/payout", owner, { userId: serverId }),
    ),
  );
  const paid = await Promise.all(
    answers
      .filter((r) => r.status === 200)
      .map((r) => json<{ paidCents: number }>(r)),
  );
  expect(paid.reduce((n, p) => n + p.paidCents, 0)).toBe(due);
  expect(await balanceOf("2210")).toBe(payable + due);
  await booksBalance();
});

/** Nothing owed is said rather than silently succeeding. */
test("paying somebody who is owed nothing is refused", async () => {
  await call("/api/pos/drawers", owner, {
    openingFloatCents: 10_000,
    terminalId: "T1",
  });
  const res = await call("/api/pos/tips/payout", owner, { userId: ownerId });
  expect([409, 200]).toContain(res.status);
  if (res.status === 200) {
    // The owner may genuinely be owed some from an earlier case; paying twice
    // is what must not work.
    const again = await call("/api/pos/tips/payout", owner, {
      userId: ownerId,
    });
    expect(again.status).toBe(409);
  }
});

/**
 * A server may see their own and not the floor's.
 *
 * What the room earned is a payroll figure. A till where anybody on a shift can
 * enumerate it is a till that publishes it.
 */
test("a counter shift sees only its own tips", async () => {
  await sellWithTip(owner, 75);
  const mine = await json<{
    owed: { userId: string }[];
    mine?: boolean;
  }>(await call("/api/pos/tips", server));
  expect(mine.mine).toBe(true);
  expect(mine.owed.every((o) => o.userId === serverId)).toBe(true);
});

/**
 * A pooled tip: most to whoever served, some to the bar.
 *
 * The ledger does not change shape for this. A tip is one credit to Tips
 * Payable for the whole amount, because the business owes all of it to
 * somebody; the shares say to whom. So the test checks both halves — the
 * liability still moves by the full tip, and the parts sum to it exactly.
 *
 * `userId` on the server's share and null on the pool, because the till does
 * not know who was on the bar and dividing a pool is somebody's decision at the
 * end of a shift.
 */
test("a pooled tip is owed to the pool as well as the server", async () => {
  await useShares([
    { to: "server", bp: 7500 },
    { to: "bar", bp: 2500 },
  ]);

  try {
    const before = await balanceOf("2210");
    const { ticketId, res } = await sellWithTip(owner, 400);
    expect(res.status).toBe(200);

    const [tip] = await rowsFor(ticketId);
    if (!tip) throw new Error("no tip was recorded");

    const shares = await db
      .select()
      .from(tipShares)
      .where(eq(tipShares.tipId, tip.id));

    expect(shares).toHaveLength(2);
    expect(shares.reduce((n, s) => n + s.amountCents, 0)).toBe(400);

    const server = shares.find((s) => s.paidTo === "server");
    const bar = shares.find((s) => s.paidTo === "bar");
    expect(server?.amountCents).toBe(300);
    expect(bar?.amountCents).toBe(100);
    // Whoever served is named; a pool is not, because nobody knows yet.
    expect(server?.userId).toBe(tip.userId);
    expect(bar?.userId).toBeNull();

    // One credit for the whole amount: the business owes all of it.
    expect(await balanceOf("2210")).toBe(before - 400);
    await booksBalance();
  } finally {
    await useShares([{ to: "server", bp: 10000 }]);
  }
});

/**
 * Shares somebody has broken do not break the tip.
 *
 * A pool that does not total 10,000 basis points cannot be paid out — it would
 * lose money or invent it. Falling back to "all of it to whoever served" owes
 * nobody anything they did not earn; refusing the tip instead would mean a
 * customer's card is charged and the business has no record of the tip at all.
 */
test("a pool that does not add up falls back to the server", async () => {
  await useShares([{ to: "bar", bp: 4000 }]);

  try {
    const { ticketId, res } = await sellWithTip(owner, 250);
    expect(res.status).toBe(200);

    const [tip] = await rowsFor(ticketId);
    if (!tip) throw new Error("no tip was recorded");
    const shares = await db
      .select()
      .from(tipShares)
      .where(eq(tipShares.tipId, tip.id));

    expect(shares).toHaveLength(1);
    expect(shares[0]?.paidTo).toBe("server");
    expect(shares[0]?.amountCents).toBe(250);
    await booksBalance();
  } finally {
    await useShares([{ to: "server", bp: 10000 }]);
  }
});

/**
 * A business running a pool paid the server the house's money.
 *
 * The owed list summed `pos.tips.amount_cents` per server — the whole gratuity
 * — while `pos.tip_shares` held what the arrangement in force actually gave
 * them. So with 60/20/20 the list said the server was owed all of it, the
 * payout handed all of it over, and the entry debited Tips Payable by all of
 * it: the bar's and the house's shares were extinguished without anybody being
 * handed them, and the liability read as settled.
 *
 * The shift report had read the shares all along and said so in its own
 * comment. Two screens, two answers, and the one that moved cash was wrong.
 */
test("a server is paid their share, and the pools are still owed", async () => {
  await useShares([
    { to: "server", bp: 6000 },
    { to: "bar", bp: 2000 },
    { to: "house", bp: 2000 },
  ]);

  try {
    const { drawer } = await json<{ drawer: { id: string } }>(
      await call("/api/pos/drawers", owner, {
        openingFloatCents: 10_000,
        terminalId: "T1",
      }),
    );

    /*
     * Measured as a change, not as a total.
     *
     * The owed list is the whole organization's, and the cases above this one
     * leave tips of their own in it. An absolute figure here would pass only
     * while this test ran first.
     */
    const poolBefore = async (pool: string) => {
      const now = await json<{
        pools?: { pool: string; amountCents: number }[];
      }>(await call("/api/pos/tips", owner));
      return now.pools?.find((p) => p.pool === pool)?.amountCents ?? 0;
    };
    const barBefore = await poolBefore("bar");
    const houseBefore = await poolBefore("house");

    const { ticketId } = await sellWithTip(server, 1000);
    const shares = await sharesFor(ticketId);
    expect(shares.map((sh) => sh.amountCents).sort((a, b) => a - b)).toEqual([
      200, 200, 600,
    ]);

    const owing = await json<{
      owed: { userId: string; amountCents: number }[];
      pools: { pool: string; amountCents: number }[];
    }>(await call("/api/pos/tips", owner));
    const theirs = owing.owed.find((o) => o.userId === serverId);
    expect(theirs?.amountCents).toBe(600);
    // And the pools are named, which nothing had ever shown.
    expect(
      (owing.pools.find((p) => p.pool === "bar")?.amountCents ?? 0) - barBefore,
    ).toBe(200);
    expect(
      (owing.pools.find((p) => p.pool === "house")?.amountCents ?? 0) -
        houseBefore,
    ).toBe(200);

    const payable = await balanceOf("2210");
    const paid = await json<{ paidCents: number }>(
      await call("/api/pos/tips/payout", owner, { userId: serverId }),
    );
    // Six hundred, not a thousand.
    expect(paid.paidCents).toBe(600);
    expect(await balanceOf("2210")).toBe(payable + 600);
    await booksBalance();

    // The server's share is settled; the two pools are not.
    const after = await sharesFor(ticketId);
    expect(after.filter((sh) => sh.paidAt !== null)).toHaveLength(1);
    expect(after.find((sh) => sh.paidAt !== null)?.userId).toBe(serverId);
    expect(after.find((sh) => sh.paidAt !== null)?.paidDrawerId).toBe(
      drawer.id,
    );

    /*
     * And a pool can be handed to somebody, which it could not before.
     *
     * A pool share has no `userId` because the till does not know who was on
     * the bar; who receives it is a decision, so the payout takes both.
     */
    const pooled = await json<{ paidCents: number }>(
      await call("/api/pos/tips/payout", owner, {
        userId: serverId,
        pool: "bar",
      }),
    );
    // Everything the bar is owed, which includes whatever earlier sales in this
    // file left in it — a pool is settled as a pool, not per ticket.
    expect(pooled.paidCents).toBe(barBefore + 200);
    expect(await balanceOf("2210")).toBe(payable + 600 + barBefore + 200);
    await booksBalance();

    const settled = await sharesFor(ticketId);
    expect(settled.filter((sh) => sh.paidAt === null)).toHaveLength(1);
    expect(settled.find((sh) => sh.paidAt === null)?.paidTo).toBe("house");
  } finally {
    await useShares([{ to: "server", bp: 10000 }]);
  }
});

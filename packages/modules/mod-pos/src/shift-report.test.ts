import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { summariseShift } from "./shift-report";

/**
 * What one person did on one shift.
 *
 * The figures an owner reads at the end of a night, and the one case that makes
 * them worth having: two people on the floor, and each one's night is their own.
 * A report that could not separate them is the spreadsheet they were keeping
 * instead.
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
    email: `report-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = up.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Report ${suffix}`, slug: `report-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: owner,
  });

  // A server on a counter role: may sell, may not manage.
  await auth.api.createOrgRole({
    body: {
      organizationId: orgId,
      role: `counter-${suffix}`,
      permission: { dashboard: ["read"], pos: ["read", "sell"] },
    },
    headers: owner,
  });
  const them = await signUpAsOwner({
    email: `report-server-${suffix}@example.test`,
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

  // Tipping on, with everything to the server, which is the default.
  await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({ tipsEnabled: true }),
  });

  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(
    await call("/api/shop/products", owner, { name: "Bun", priceCents: 1000 }),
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

/** Ring up `quantity` buns for a party of `guests`, tip, and close the bill. */
async function serve(
  headers: Headers,
  what: {
    quantity: number;
    guests?: number;
    tipCents?: number;
    terminalId?: string;
  },
) {
  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", headers, {
      terminalId: what.terminalId ?? "T1",
      orderType: what.guests === undefined ? "takeaway" : "eat_in",
      ...(what.guests === undefined ? {} : { guests: what.guests }),
    }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, headers, {
    productId,
    variantId,
    quantity: what.quantity,
  });
  const res = await call(
    `/api/pos/tickets/${ticket.ticket.id}/tender`,
    headers,
    {
      method: "card",
      card: {
        reference: `ch_${crypto.randomUUID().slice(0, 12)}`,
        tipCents: what.tipCents ?? 0,
      },
    },
  );
  if (res.status !== 200) throw new Error(`tender said ${res.status}`);
  return ticket.ticket.id;
}

/**
 * The whole feature in one night.
 *
 * A server's own shift: two tables, a takeaway, a tip, and a discount they gave.
 * Every figure here is one somebody is paid or questioned on, so each is read
 * rather than assumed from the shape of the response.
 */
test("a shift reports what one person sold, served and is owed", async () => {
  const on = await json<{ shift: { id: string } }>(
    await call("/api/pos/shifts/clock-in", server, { terminalId: "T1" }),
  );
  const shiftId = on.shift.id;

  // Two buns for a two, and a tip on the slip.
  await serve(server, { quantity: 2, guests: 2, tipCents: 400 });
  // Four buns for a four, no tip.
  await serve(server, { quantity: 4, guests: 4 });
  // And one over the counter, which has no covers.
  await serve(server, { quantity: 1 });

  const read = await json<{
    shift: { name: string; onNow: boolean };
    figures: {
      bills: number;
      salesCents: number;
      tableBills: number;
      covers: number;
      perCoverCents: number;
      tipsEarnedCents: number;
      tipsOwedCents: number;
      discounts: number;
    };
  }>(await call(`/api/pos/shifts/${shiftId}/report`, server));

  expect(read.shift.name).toBe("Sam");
  expect(read.shift.onNow).toBe(true);
  expect(read.figures.bills).toBe(3);
  // Seven buns at ten pounds, tax-free in this test org.
  expect(read.figures.salesCents).toBe(7000);
  expect(read.figures.tableBills).toBe(2);
  expect(read.figures.covers).toBe(6);
  // Sixty pounds across six covers, and the counter sale is not in it.
  expect(read.figures.perCoverCents).toBe(1000);
  expect(read.figures.tipsEarnedCents).toBe(400);
  // Taken and not yet handed over, which is what a payout list reads.
  expect(read.figures.tipsOwedCents).toBe(400);
  expect(read.figures.discounts).toBe(0);
});

/**
 * A manager's bills are not the server's, and the report must not mix them.
 *
 * This is the case the figures exist for. A single-account test cannot see the
 * difference, and a report that summed the floor would be the till's existing
 * daily total with a name typed on it.
 */
test("another person's sales are not in it", async () => {
  const theirs = await json<{ shift: { id: string } }>(
    await call("/api/pos/shifts/clock-in", owner, { terminalId: "T5" }),
  );
  /*
   * On the owner's own till, and the terminal matters.
   *
   * Whoever has an open shift at a device is who the till attributes to — a
   * punch at a till is an identification at it, the same as tapping a code. So
   * selling on T1 while Sam is on there would be Sam's sale, correctly, and
   * this test would be asserting the opposite of what it says.
   */
  await serve(owner, { quantity: 3, guests: 3, terminalId: "T5" });

  const mine = await json<{ figures: { bills: number; salesCents: number } }>(
    await call(`/api/pos/shifts/${theirs.shift.id}/report`, owner),
  );
  expect(mine.figures.bills).toBe(1);
  expect(mine.figures.salesCents).toBe(3000);
});

/**
 * A discount is attributed to whoever gave it, not to whoever served the bill.
 *
 * An owner reads this figure looking for a problem, so it has to name the right
 * person: a manager taking money off somebody else's table has done that, and
 * the server has not.
 */
test("a discount belongs to whoever gave it", async () => {
  const on = await json<{ shift: { id: string } }>(
    await call("/api/pos/shifts/clock-in", server, { terminalId: "T2" }),
  );

  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", server, {
      terminalId: "T2",
      orderType: "eat_in",
      guests: 2,
    }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, server, {
    productId,
    variantId,
    quantity: 1,
  });

  // The manager takes a pound off, on the server's table.
  const off = await call(
    `/api/pos/tickets/${ticket.ticket.id}/discount`,
    owner,
    {
      amountCents: 100,
      reason: "a long wait",
    },
  );
  expect(off.status).toBe(200);
  await call(`/api/pos/tickets/${ticket.ticket.id}/tender`, server, {
    method: "card",
    card: { reference: `ch_${crypto.randomUUID().slice(0, 12)}` },
  });

  const theirs = await json<{
    figures: { discounts: number; discountedCents: number };
  }>(await call(`/api/pos/shifts/${on.shift.id}/report`, server));
  expect(theirs.figures.discounts).toBe(0);
  expect(theirs.figures.discountedCents).toBe(0);
});

/**
 * A server may read their own and nobody else's.
 *
 * Their own, because a tip they are owed is their money and a till that makes
 * somebody ask a manager what they earned is a till people keep notes beside.
 * Nobody else's, because a shift report is a payroll document.
 */
test("somebody else's shift needs pos:manage", async () => {
  const theirs = await json<{ shift: { id: string } }>(
    await call("/api/pos/shifts/clock-in", owner, { terminalId: "T6" }),
  );
  const refused = await call(
    `/api/pos/shifts/${theirs.shift.id}/report`,
    server,
  );
  expect(refused.status).toBe(403);

  const mine = await json<{ shift: { id: string } }>(
    await call("/api/pos/shifts/clock-in", server, { terminalId: "T7" }),
  );
  const allowed = await call(`/api/pos/shifts/${mine.shift.id}/report`, server);
  expect(allowed.status).toBe(200);
});

/** A shift belonging to another business is not found, rather than refused. */
test("a shift from somewhere else is not there", async () => {
  const nowhere = await call(
    `/api/pos/shifts/${crypto.randomUUID()}/report`,
    owner,
  );
  expect(nowhere.status).toBe(404);
});

/**
 * The arithmetic on its own, for the two cases a dining room hits nightly.
 *
 * A party size of zero is not a party, and a pooled tip's house share carries no
 * server id — reading the whole tip instead would tell somebody they are owed
 * money the bar is getting.
 */
test("covers come only from bills that have them", () => {
  const figures = summariseShift(
    [
      { status: "closed", guests: 4, paidCents: 8000 },
      { status: "closed", guests: null, paidCents: 500 },
      { status: "closed", guests: 0, paidCents: 300 },
      { status: "voided", guests: 2, paidCents: 9999 },
    ],
    [{ kind: "void", amountCents: 9999 }],
    [
      { amountCents: 800, paid: false },
      { amountCents: 200, paid: true },
    ],
  );

  expect(figures.bills).toBe(3);
  expect(figures.salesCents).toBe(8800);
  expect(figures.covers).toBe(4);
  expect(figures.tableBills).toBe(1);
  expect(figures.perCoverCents).toBe(2000);
  expect(figures.voids).toBe(1);
  expect(figures.voidedCents).toBe(9999);
  expect(figures.tipsEarnedCents).toBe(1000);
  expect(figures.tipsOwedCents).toBe(800);
});

/** Nothing worked, and the report says so rather than dividing by it. */
test("an empty shift reports zeroes", () => {
  const figures = summariseShift([], [], []);
  expect(figures.bills).toBe(0);
  expect(figures.perCoverCents).toBe(0);
});

/**
 * A pooled tip: the server's line, not the whole tip.
 *
 * The house share of a pooled tip is not money this person is owed, and a report
 * that read `pos.tips.amount_cents` would tell them it was. With everything going
 * to the server — the default — the two figures are identical, so this is the
 * only case that can tell them apart.
 *
 * Last in the file on purpose: it changes a setting the whole business shares.
 */
test("a pooled tip shows the server's share and not the house's", async () => {
  const set = await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({
      tipsEnabled: true,
      tipShares: [
        { to: "server", bp: 7000 },
        { to: "bar", bp: 3000 },
      ],
    }),
  });
  expect(set.status).toBe(200);

  /*
   * Off, then on again, so this shift's window starts here.
   *
   * Clocking in while already on returns the shift somebody is already working
   * rather than opening a second — so without this the earlier tip in this file
   * is inside the window and the figure is the sum of both nights.
   */
  await call("/api/pos/shifts/clock-out", server, {});
  const on = await json<{ shift: { id: string } }>(
    await call("/api/pos/shifts/clock-in", server, { terminalId: "T8" }),
  );
  await serve(server, {
    quantity: 1,
    guests: 2,
    tipCents: 1000,
    terminalId: "T8",
  });

  const read = await json<{
    figures: { tipsEarnedCents: number; tipsOwedCents: number };
  }>(await call(`/api/pos/shifts/${on.shift.id}/report`, server));
  expect(read.figures.tipsEarnedCents).toBe(700);
  expect(read.figures.tipsOwedCents).toBe(700);
});

/**
 * A rehearsal is practice, and the report counted it as a night's work.
 *
 * Rehearsal mode exists so somebody can be taught the till on a real screen
 * with nothing reaching the books, and every other reader of a ticket knows it:
 * what a server is owed in tips is read with `sandbox = false`, with a comment
 * saying that asking a business to hand over practice money would be asking for
 * real cash out of a real drawer.
 *
 * The shift report did not, because it reads by person and time window rather
 * than by the drawer that carries the flag. So an hour's training produced a
 * payroll document saying the trainee had sold several hundred, served that many
 * covers and voided whatever they had been shown how to void.
 */
test("an hour of rehearsal is not on anybody's shift", async () => {
  const on = await json<{ shift: { id: string } }>(
    await call("/api/pos/shifts/clock-in", server, { terminalId: "T9" }),
  );
  const before = await json<{ figures: { bills: number; salesCents: number } }>(
    await call(`/api/pos/shifts/${on.shift.id}/report`, owner),
  );

  await call("/api/pos/sandbox", owner, { on: true });
  try {
    await serve(server, { quantity: 3, guests: 2, tipCents: 500 });
  } finally {
    await call("/api/pos/sandbox", owner, { on: false });
  }

  const after = await json<{
    figures: { bills: number; salesCents: number; covers: number };
  }>(await call(`/api/pos/shifts/${on.shift.id}/report`, owner));
  expect(after.figures.bills).toBe(before.figures.bills);
  expect(after.figures.salesCents).toBe(before.figures.salesCents);

  // And a real sale on the same shift still counts, so this is a filter rather
  // than a report that has stopped working.
  await serve(server, { quantity: 1 });
  const live = await json<{ figures: { bills: number } }>(
    await call(`/api/pos/shifts/${on.shift.id}/report`, owner),
  );
  expect(live.figures.bills).toBe(before.figures.bills + 1);

  await call("/api/pos/shifts/clock-out", server, {});
});

/**
 * And a server can find it.
 *
 * The route lets anybody read their own shift, and its only caller was the
 * Shifts screen behind `pos:manage`. So the figures a server is owed were
 * reachable by nobody who was not a manager.
 */
test("the till's own shift card asks for the server's own report", async () => {
  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();
  const card = ui.slice(ui.indexOf("const onShift = useQuery"));
  expect(card.slice(0, 2000)).toContain(
    "`/api/pos/shifts/${ownShiftId}/report`",
  );
});

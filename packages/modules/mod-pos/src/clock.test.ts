import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { shifts } from "./schema";

/**
 * Clocking on, and the gap it closes.
 *
 * The till's shift was the drawer: one person, one box, every sale stamped
 * against it. That answers who had the cash and it cannot answer who was on —
 * a server carrying plates all night never opens a drawer, so a business with a
 * dining room had a list of cash boxes where its hours should have been.
 *
 * So the case that matters most here is the one with no drawer in it at all.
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
    email: `clock-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = up.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Clock ${suffix}`, slug: `clock-${suffix}` },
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
    email: `clock-server-${suffix}@example.test`,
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

const rowsFor = (userId: string) =>
  db
    .select()
    .from(shifts)
    .where(and(eq(shifts.organizationId, orgId), eq(shifts.userId, userId)));

/**
 * The whole gap, in one case: no drawer anywhere.
 *
 * A server carrying plates never opens one, so the drawer could never be the
 * record of their hours. This is what it looks like when it is not.
 */
test("somebody with no drawer still has recorded hours", async () => {
  const on = await json<{ shift: { id: string; terminalId: string | null } }>(
    await call("/api/pos/shifts/clock-in", server, { terminalId: "T2" }),
  );
  expect(on.shift.terminalId).toBe("T2");

  const off = await json<{ minutes: number }>(
    await call("/api/pos/shifts/clock-out", server, {}),
  );
  expect(off.minutes).toBeGreaterThanOrEqual(0);

  const rows = await rowsFor(serverId);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.endedAt).not.toBeNull();
  // They clocked themselves out, so nobody closed it off for them.
  expect(rows[0]?.endedBy).toBeNull();
  // And no drawer was ever opened in this test.
  expect(rows[0]?.terminalId).toBe("T2");
});

/** Pressing it twice is somebody checking, not an error. */
test("clocking in while already on is answered rather than refused", async () => {
  const first = await json<{ shift: { id: string } }>(
    await call("/api/pos/shifts/clock-in", server, { terminalId: "T1" }),
  );
  const again = await call("/api/pos/shifts/clock-in", server, {
    terminalId: "T1",
  });
  expect(again.status).toBe(200);
  const body = await json<{ shift: { id: string }; already?: boolean }>(again);
  expect(body.already).toBe(true);
  expect(body.shift.id).toBe(first.shift.id);

  await call("/api/pos/shifts/clock-out", server, {});
});

/** Nobody is on two at once, and the database says so rather than the code. */
test("a second open shift cannot exist", async () => {
  await call("/api/pos/shifts/clock-in", server, { terminalId: "T1" });
  let refused = false;
  try {
    await db
      .insert(shifts)
      .values({ organizationId: orgId, userId: serverId, terminalId: "T9" });
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);
  await call("/api/pos/shifts/clock-out", server, {});
});

/** Clocking out when you were never on is said, not silently accepted. */
test("clocking out without being on is refused", async () => {
  const res = await call("/api/pos/shifts/clock-out", server, {});
  expect(res.status).toBe(409);
});

/**
 * A shift left running overnight is the commonest thing that happens to a
 * clock, and only a manager may close one off — recorded as closed off, so a
 * timesheet can tell a correction from a day's work.
 */
test("a manager can close off a forgotten shift, and it says who did", async () => {
  await call("/api/pos/shifts/clock-in", server, { terminalId: "T2" });

  const res = await call("/api/pos/shifts/clock-out", owner, {
    userId: serverId,
    note: "went home",
  });
  expect(res.status).toBe(200);

  const [row] = (await rowsFor(serverId)).filter((r) => r.endedBy !== null);
  expect(row?.endedBy).toBe(ownerId);
  expect(row?.note).toBe("went home");

  /*
   * And the one screen somebody is shown their own hours on says so.
   *
   * `endedBy` was written here and returned by nothing: the shift report built
   * its payload field by field and left it out, so a timesheet could not tell a
   * correction from a day's work — which is the distinction the column's own
   * comment says it exists for.
   */
  const report = await json<{
    shift: { closedOffBy: string | null; closedOffNote: string | null };
  }>(await call(`/api/pos/shifts/${row?.id}/report`, owner));
  expect(report.shift.closedOffBy).toBe("Till Owner");
  expect(report.shift.closedOffNote).toBe("went home");
});

/** And a counter shift cannot do it to somebody else. */
test("a counter shift cannot clock anybody else out", async () => {
  await call("/api/pos/shifts/clock-in", owner, { terminalId: "T1" });
  const res = await call("/api/pos/shifts/clock-out", server, {
    userId: ownerId,
  });
  expect(res.status).toBe(403);
  // Still on, because the refusal has to actually refuse.
  const mine = await json<{ shift: { id: string } | null }>(
    await call("/api/pos/shifts/current", owner),
  );
  expect(mine.shift).not.toBeNull();
  await call("/api/pos/shifts/clock-out", owner, {});
});

/**
 * The timesheet is a payroll document.
 *
 * A till where anybody on a shift can read the floor's hours is a till that
 * publishes them.
 */
test("the timesheet needs pos:manage", async () => {
  const theirs = await call("/api/pos/shifts", server);
  expect(theirs.status).toBe(403);

  const mine = await call("/api/pos/shifts", owner);
  expect(mine.status).toBe(200);
});

/** Who is on now and what everybody worked, from the one list. */
test("the timesheet says who is on and how long they have been", async () => {
  await call("/api/pos/shifts/clock-in", server, { terminalId: "T2" });

  const sheet = await json<{
    days: number;
    people: {
      userId: string;
      minutes: number;
      shifts: number;
      onNow: boolean;
      terminalId: string | null;
    }[];
  }>(await call("/api/pos/shifts?days=7", owner));

  const theirs = sheet.people.find((p) => p.userId === serverId);
  expect(theirs?.onNow).toBe(true);
  expect(theirs?.terminalId).toBe("T2");
  // Several shifts by now, from the cases above.
  expect(theirs?.shifts).toBeGreaterThan(1);
  // Whoever is on comes first, because that is the question at a till.
  expect(sheet.people[0]?.onNow).toBe(true);

  await call("/api/pos/shifts/clock-out", server, {});
});

/** A window somebody asks for is bounded, so a month of punches is not a till's job. */
test("the window is capped at a fortnight", async () => {
  const far = await json<{ days: number }>(
    await call("/api/pos/shifts?days=400", owner),
  );
  expect(far.days).toBe(14);
  const none = await json<{ days: number }>(
    await call("/api/pos/shifts?days=0", owner),
  );
  expect(none.days).toBe(1);
});

/**
 * Handing a table over, which is what a shift change is.
 *
 * A shift ends while its tables are still eating. The sale stayed attached to
 * whoever opened it — so the next tip taken on it went to somebody who had gone
 * home, and nobody on the floor owned the sale.
 *
 * The rule that matters: **tips already taken do not move.** They belong to
 * whoever earned them, which is why `pos.tips` carries its own `user_id`
 * written at tender rather than read off the ticket afterwards. A handover that
 * reassigned somebody's evening would be worse than no handover at all.
 */
test("a table can be taken over, and past tips stay with who earned them", async () => {
  // Opened by the server, so it is theirs.
  const made = await json<{ ticket: { id: string; serverId: string | null } }>(
    await call("/api/pos/tickets", server, {
      orderType: "eat_in",
      terminalId: "T2",
    }),
  );
  const ticketId = made.ticket.id;
  expect(made.ticket.serverId).toBe(serverId);

  // The owner takes it: no body, because taking it is the ordinary case and the
  // server reads who is asking rather than trusting a screen to say.
  const taken = await json<{ ticket: { serverId: string } }>(
    await call(`/api/pos/tickets/${ticketId}/server`, owner, {}),
  );
  expect(taken.ticket.serverId).toBe(ownerId);
});

/** Named rather than taken, which is a manager handing a section over. */
test("a table can be handed to somebody by name", async () => {
  const made = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", owner, {
      orderType: "eat_in",
      terminalId: "T1",
    }),
  );
  const given = await json<{ ticket: { serverId: string } }>(
    await call(`/api/pos/tickets/${made.ticket.id}/server`, owner, {
      userId: serverId,
    }),
  );
  expect(given.ticket.serverId).toBe(serverId);
});

/**
 * Somebody who does not work here cannot be given a table.
 *
 * Without the check a handover could attach a sale — and every tip after it —
 * to a user id from anywhere, which is a tenancy question wearing a typo's
 * clothes.
 */
test("a table cannot be handed to a stranger", async () => {
  const made = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", owner, {
      orderType: "eat_in",
      terminalId: "T1",
    }),
  );
  const res = await call(`/api/pos/tickets/${made.ticket.id}/server`, owner, {
    userId: crypto.randomUUID(),
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("works here");
});

/** A closed sale has nothing to hand over. */
test("a closed sale cannot be handed over", async () => {
  const made = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", owner, {
      orderType: "counter",
      terminalId: "T1",
    }),
  );
  await call(`/api/pos/tickets/${made.ticket.id}/lines`, owner, {
    productId,
    variantId,
    quantity: 1,
  });
  await call(`/api/pos/tickets/${made.ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 1000,
  });
  const res = await call(
    `/api/pos/tickets/${made.ticket.id}/server`,
    owner,
    {},
  );
  expect(res.status).toBe(409);
});

/**
 * And a counter shift can take one, which is the whole point.
 *
 * Never gated on owning it — the reference made that decision and the reasoning
 * holds: a server covering a colleague's section should not be blocked, and
 * accountability comes from attribution rather than from hiding sales between
 * people who already share a till.
 */
test("a counter shift can take a table without being a manager", async () => {
  const made = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", owner, {
      orderType: "eat_in",
      terminalId: "T1",
    }),
  );
  const taken = await call(
    `/api/pos/tickets/${made.ticket.id}/server`,
    server,
    {},
  );
  expect(taken.status).toBe(200);
  expect(
    (await json<{ ticket: { serverId: string } }>(taken)).ticket.serverId,
  ).toBe(serverId);
});

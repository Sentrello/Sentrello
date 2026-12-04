import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, isNull, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import posModule from "./index";
import { shifts } from "./schema";

/**
 * Who is serving at a shared till.
 *
 * A counter is signed into the platform once, as the business. The people
 * working it tap four digits between customers, and that is what decides whose
 * name goes on a ticket and whose tips those are — an *identification* at a
 * device, never an authorisation.
 *
 * Three things have to hold or the feature is worse than not having it. A code
 * must not be guessable at leisure, because four digits is ten thousand
 * possibilities and the whole point is that it can be typed quickly. Two people
 * must never share one, or their sales cannot be told apart, which is the only
 * thing this exists for. And the till has to attribute to whoever is signed in
 * rather than to the account the device happens to hold.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let owner: Headers;
let ownerId: string;
let danaId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const send = (path: string, method: string, body?: unknown) =>
  app.request(`http://localhost${path}`, {
    method,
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
    email: `signin-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no cookie");
  owner = new Headers({ cookie, "content-type": "application/json" });
  ownerId = up.response.user.id;

  const org = await auth.api.createOrganization({
    body: { name: `SignIn ${suffix}`, slug: `signin-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("no organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: owner,
  });

  // A second person on the floor, who is the one with a code.
  const dana = await signUpAsOwner({
    email: `dana-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Dana",
  });
  danaId = dana.response.user.id;
  await db
    .insert(schema.member)
    .values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId: danaId,
      role: "member",
      createdAt: new Date(),
    })
    .onConflictDoNothing();
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  for (const id of [ownerId, danaId]) {
    await db.delete(schema.session).where(eq(schema.session.userId, id));
    await db.delete(schema.account).where(eq(schema.account.userId, id));
    await db.delete(schema.user).where(eq(schema.user.id, id));
  }
});

const openShiftOf = async (userId: string) => {
  const [row] = await db
    .select()
    .from(shifts)
    .where(
      and(
        eq(shifts.organizationId, orgId),
        eq(shifts.userId, userId),
        isNull(shifts.endedAt),
      ),
    )
    .limit(1);
  return row ?? null;
};

test("a code signs somebody in and opens their shift", async () => {
  resetRateLimits();
  const set = await send(`/api/pos/staff-codes/${danaId}`, "PUT", {
    code: "4821",
  });
  expect(set.status).toBe(200);

  const inAt = await send("/api/pos/sign-in", "POST", {
    code: "4821",
    terminalId: "T1",
  });
  expect(inAt.status).toBe(200);
  const who = await json<{ servingAs: { userId: string; name: string } }>(inAt);
  expect(who.servingAs.userId).toBe(danaId);
  expect(who.servingAs.name).toBe("Dana");

  const shift = await openShiftOf(danaId);
  expect(shift?.terminalId).toBe("T1");
});

/**
 * One answer for a wrong code and a code belonging to nobody.
 *
 * A till that said "that code is not in use" would let somebody stand at a
 * counter and map which codes exist, four digits at a time.
 */
test("a code nobody has is refused the same way as a wrong one", async () => {
  resetRateLimits();
  const refused = await send("/api/pos/sign-in", "POST", {
    code: "0000",
    terminalId: "T1",
  });
  expect(refused.status).toBe(401);
  expect((await json<{ error: string }>(refused)).error).toBe(
    "that was not recognised",
  );
});

/**
 * Guessing is capped, which is the actual protection.
 *
 * Four digits is ten thousand possibilities and the code has to be typeable
 * between customers, so the stored form cannot be what defends it. Ten a minute
 * makes ten thousand guesses a day and a half of uninterrupted trying at one
 * till, with a queue forming.
 */
test("a till cannot be used to guess codes at leisure", async () => {
  resetRateLimits();
  let refused = 0;
  for (let i = 0; i < 20; i += 1) {
    const res = await send("/api/pos/sign-in", "POST", {
      code: `${1000 + i}`,
      terminalId: "T1",
    });
    if (res.status === 429) refused += 1;
  }
  expect(refused).toBeGreaterThan(0);
  resetRateLimits();
});

/** Two people sharing a code is two people whose sales cannot be told apart. */
test("a code already in use cannot be given to somebody else", async () => {
  resetRateLimits();
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { code: "4821" });
  const clash = await send(`/api/pos/staff-codes/${ownerId}`, "PUT", {
    code: "4821",
  });
  expect(clash.status).toBe(409);
});

/**
 * The sale belongs to whoever is signed in, not to the account the till holds.
 *
 * This is the whole point. Attributing to the session would put an evening's
 * takings — and every tip — against one account on a shared counter.
 */
test("a ticket is attributed to whoever is at the till", async () => {
  resetRateLimits();
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { code: "4821" });
  await send("/api/pos/sign-in", "POST", { code: "4821", terminalId: "T1" });

  const ticket = await json<{ ticket: { id: string; serverId: string } }>(
    await send("/api/pos/tickets", "POST", { terminalId: "T1" }),
  );
  expect(ticket.ticket.serverId).toBe(danaId);
  // And the owner is signed in as the *device*, so this proves it is not that.
  expect(ticket.ticket.serverId).not.toBe(ownerId);
});

/**
 * Walking to the other till carries the same shift across the room.
 *
 * Somebody who was serving on one terminal and moves has not started a second
 * shift, and a timesheet that said otherwise would pay them twice.
 */
test("moving terminals moves the shift rather than opening a second", async () => {
  resetRateLimits();
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { code: "4821" });
  await send("/api/pos/sign-in", "POST", { code: "4821", terminalId: "T1" });
  const first = await openShiftOf(danaId);

  await send("/api/pos/sign-in", "POST", { code: "4821", terminalId: "T2" });
  const second = await openShiftOf(danaId);

  expect(second?.id).toBe(first?.id);
  expect(second?.terminalId).toBe("T2");
});

/** A code that outlived its membership signs nobody in. */
test("somebody who has left cannot sign in", async () => {
  resetRateLimits();
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { code: "4821" });
  await db
    .delete(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.member.userId, danaId),
      ),
    );
  try {
    const refused = await send("/api/pos/sign-in", "POST", {
      code: "4821",
      terminalId: "T1",
    });
    expect(refused.status).toBe(401);
  } finally {
    await db
      .insert(schema.member)
      .values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        userId: danaId,
        role: "member",
        createdAt: new Date(),
      })
      .onConflictDoNothing();
  }
});

/*
 * Shut out is shut out of the shift already open.
 *
 * Switching a code off stopped the next sign-in, and the one already open kept
 * serving: new bills went on landing in the name of the person just shut out,
 * and of somebody removed from the business altogether.
 */
test("a code switched off, or a person who left, stops taking the till's bills", async () => {
  resetRateLimits();
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", {
    code: "4821",
    active: true,
  });
  await send("/api/pos/sign-in", "POST", { code: "4821", terminalId: "T7" });

  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { active: false });
  try {
    const off = await json<{ ticket: { serverId: string } }>(
      await send("/api/pos/tickets", "POST", { terminalId: "T7" }),
    );
    expect(off.ticket.serverId, "a switched-off code took a bill").toBe(
      ownerId,
    );
  } finally {
    await send(`/api/pos/staff-codes/${danaId}`, "PUT", { active: true });
  }

  await db
    .delete(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.member.userId, danaId),
      ),
    );
  try {
    const gone = await json<{ ticket: { serverId: string } }>(
      await send("/api/pos/tickets", "POST", { terminalId: "T7" }),
    );
    expect(gone.ticket.serverId, "somebody who left took a bill").toBe(ownerId);
  } finally {
    await db
      .insert(schema.member)
      .values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        userId: danaId,
        role: "member",
        createdAt: new Date(),
      })
      .onConflictDoNothing();
  }
});

/** A list screen says whether somebody has a code, never what it is. */
test("the list never carries the codes themselves", async () => {
  resetRateLimits();
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { code: "4821" });
  const listed = await send("/api/pos/staff-codes", "GET");
  const body = await listed.text();
  expect(body).toContain("hasCode");
  expect(body).not.toContain("4821");
});

/** A badge is scanned rather than typed, and signs somebody in the same way. */
test("a badge signs somebody in", async () => {
  resetRateLimits();
  const set = await send(`/api/pos/staff-codes/${danaId}`, "PUT", {
    badge: "EMP-00417-DANA",
  });
  expect(set.status).toBe(200);

  const inAt = await send("/api/pos/sign-in", "POST", {
    badge: "EMP-00417-DANA",
    terminalId: "T1",
  });
  expect(inAt.status).toBe(200);
  expect(
    (await json<{ servingAs: { userId: string } }>(inAt)).servingAs.userId,
  ).toBe(danaId);

  // And a badge that is not theirs is refused like anything else.
  resetRateLimits();
  const wrong = await send("/api/pos/sign-in", "POST", {
    badge: "EMP-00418-SOMEBODY",
    terminalId: "T1",
  });
  expect(wrong.status).toBe(401);
});

/**
 * A section: a bill on somebody's table is theirs without anybody choosing.
 *
 * This is the point of assigning tables. A till that asked "who are you?" on
 * every sale is a till people work around, and the answer they pick in a hurry
 * is whoever is at the top of the list.
 */
test("a bill opened on a server's table belongs to them", async () => {
  resetRateLimits();

  // A room with one table in it.
  const floor = await json<{ floor: { id: string } }>(
    await send("/api/pos/floors", "POST", { name: `Front ${suffix}` }),
  );
  const table = await json<{ table: { id: string } }>(
    await send("/api/pos/tables", "POST", {
      floorId: floor.floor.id,
      name: "Six",
      seats: 4,
    }),
  );

  // Dana looks after it.
  const given = await send(`/api/pos/sections/${danaId}`, "PUT", {
    tableIds: [table.table.id],
  });
  expect(given.status).toBe(200);

  /*
   * Opened by the owner, with nobody signed in at this till, so the only thing
   * that could make the bill Dana's is the table.
   */
  const ticket = await json<{ ticket: { id: string } }>(
    await send("/api/pos/tickets", "POST", {
      terminalId: "T9",
      orderType: "eat_in",
    }),
  );
  await send(`/api/pos/tickets/${ticket.ticket.id}/tables`, "PUT", {
    tableIds: [table.table.id],
  });

  const read = await json<{ ticket: { serverId: string | null } }>(
    await send(`/api/pos/tickets/${ticket.ticket.id}`, "GET"),
  );
  expect(read.ticket.serverId).toBe(danaId);
});

/** And a table nobody looks after leaves the bill as it was. */
test("an unassigned table changes nothing", async () => {
  resetRateLimits();
  const floor = await json<{ floor: { id: string } }>(
    await send("/api/pos/floors", "POST", { name: `Back ${suffix}` }),
  );
  const table = await json<{ table: { id: string } }>(
    await send("/api/pos/tables", "POST", {
      floorId: floor.floor.id,
      name: "Nine",
      seats: 2,
    }),
  );

  const ticket = await json<{ ticket: { id: string; serverId: string } }>(
    await send("/api/pos/tickets", "POST", {
      terminalId: "T9",
      orderType: "eat_in",
    }),
  );
  const was = ticket.ticket.serverId;

  await send(`/api/pos/tickets/${ticket.ticket.id}/tables`, "PUT", {
    tableIds: [table.table.id],
  });
  const read = await json<{ ticket: { serverId: string | null } }>(
    await send(`/api/pos/tickets/${ticket.ticket.id}`, "GET"),
  );
  expect(read.ticket.serverId).toBe(was);
});

/**
 * And the other half of the same rule: a table does not outrank a person.
 *
 * Somebody who has tapped their code at this till is serving. Seating their
 * party on a table that belongs to Dana's section — because the room is busy,
 * because Dana is on a break, because a six turned up for a four — must not
 * quietly hand the bill, and the tips on it, to Dana.
 *
 * The condition that decides this has two halves and the one above only proves
 * the first. Without this test the table could win over everybody and the
 * suite would still be green.
 */
test("a table does not take a bill from whoever is signed in", async () => {
  resetRateLimits();

  const floor = await json<{ floor: { id: string } }>(
    await send("/api/pos/floors", "POST", { name: `Terrace ${suffix}` }),
  );
  const table = await json<{ table: { id: string } }>(
    await send("/api/pos/tables", "POST", {
      floorId: floor.floor.id,
      name: "Twelve",
      seats: 6,
    }),
  );
  await send(`/api/pos/sections/${danaId}`, "PUT", {
    tableIds: [table.table.id],
  });

  // The owner is working this till tonight, and says so with a code.
  await send(`/api/pos/staff-codes/${ownerId}`, "PUT", { code: "9075" });
  const inAt = await send("/api/pos/sign-in", "POST", {
    code: "9075",
    terminalId: "T7",
  });
  expect(inAt.status).toBe(200);

  const ticket = await json<{ ticket: { id: string; serverId: string } }>(
    await send("/api/pos/tickets", "POST", {
      terminalId: "T7",
      orderType: "eat_in",
    }),
  );
  expect(ticket.ticket.serverId).toBe(ownerId);

  await send(`/api/pos/tickets/${ticket.ticket.id}/tables`, "PUT", {
    tableIds: [table.table.id],
  });
  const read = await json<{ ticket: { serverId: string | null } }>(
    await send(`/api/pos/tickets/${ticket.ticket.id}`, "GET"),
  );
  expect(read.ticket.serverId).toBe(ownerId);
});

/** Typing your code again at the till you are on is not a second shift. */
test("signing in again at the same till keeps the one shift", async () => {
  resetRateLimits();
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { code: "4821" });
  await send("/api/pos/sign-in", "POST", { code: "4821", terminalId: "T5" });
  const first = await openShiftOf(danaId);
  await send("/api/pos/sign-in", "POST", { code: "4821", terminalId: "T5" });
  const second = await openShiftOf(danaId);
  expect(second?.id).toBe(first?.id);
});

/**
 * Moving a bill across the room keeps its server.
 *
 * Only the first table chosen decides who is looking after the party.
 */
test("moving a bill to another server's table keeps it with the first", async () => {
  resetRateLimits();
  const floor = await json<{ floor: { id: string } }>(
    await send("/api/pos/floors", "POST", { name: `Move ${suffix}` }),
  );
  const tableOf = async (name: string) =>
    (
      await json<{ table: { id: string } }>(
        await send("/api/pos/tables", "POST", {
          floorId: floor.floor.id,
          name,
          seats: 4,
        }),
      )
    ).table.id;
  const a = await tableOf("A");
  const b = await tableOf("B");
  await send(`/api/pos/sections/${danaId}`, "PUT", { tableIds: [a] });
  await send(`/api/pos/sections/${ownerId}`, "PUT", { tableIds: [b] });

  const ticket = await json<{ ticket: { id: string } }>(
    await send("/api/pos/tickets", "POST", {
      terminalId: "T8",
      orderType: "eat_in",
    }),
  );
  await send(`/api/pos/tickets/${ticket.ticket.id}/tables`, "PUT", {
    tableIds: [a],
  });
  await send(`/api/pos/tickets/${ticket.ticket.id}/tables`, "PUT", {
    tableIds: [b],
  });
  const read = await json<{ ticket: { serverId: string | null } }>(
    await send(`/api/pos/tickets/${ticket.ticket.id}`, "GET"),
  );
  expect(read.ticket.serverId).toBe(danaId);
});

/**
 * Setting one way of signing in leaves the other alone, and a save does not
 * switch back on a code somebody turned off. Both used to happen: the route
 * replaced the whole row, writing null over whichever field was not sent and
 * `active: true` over whatever was there.
 */
test("setting a badge keeps the code, and a save keeps a code turned off", async () => {
  resetRateLimits();
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", {
    code: null,
    badge: null,
  });
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { code: "4821" });
  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { active: false });
  const badged = await json<{
    staffCode: { hasCode: boolean; hasBadge: boolean; active: boolean };
  }>(
    await send(`/api/pos/staff-codes/${danaId}`, "PUT", {
      badge: "EMP-00417-DANA",
    }),
  );
  expect(badged.staffCode).toMatchObject({
    hasCode: true,
    hasBadge: true,
    active: false,
  });

  // Null still clears, one field at a time.
  const cleared = await json<{
    staffCode: { hasCode: boolean; hasBadge: boolean };
  }>(await send(`/api/pos/staff-codes/${danaId}`, "PUT", { badge: null }));
  expect(cleared.staffCode).toMatchObject({ hasCode: true, hasBadge: false });

  await send(`/api/pos/staff-codes/${danaId}`, "PUT", { active: true });
});

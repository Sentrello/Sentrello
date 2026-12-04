import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { modifierGroups, tables } from "./schema";

/**
 * The room, and where a sale sits in it.
 *
 * The shape being protected is that a ticket's link to a table is a list. A
 * party of twelve across three four-tops is one bill on three tables, and the
 * single column this replaced could not express it at all — which is why that
 * column was dropped rather than kept beside the join.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let userId: string;
let headers: Headers;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const get = (path: string) =>
  app.request(`http://localhost${path}`, { headers });
const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
const patch = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
const put = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body),
  });

interface TableRow {
  id: string;
  name: string;
  x: number;
  y: number;
  rotation: number;
  shape: string;
  sale: { ticketId: string; number: string; guests: number | null } | null;
}
interface FloorRow {
  id: string;
  name: string;
  tables: TableRow[];
}

const plan = async (): Promise<FloorRow[]> =>
  (await json<{ floors: FloorRow[] }>(await get("/api/pos/floors"))).floors;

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
    email: `floors-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Floors ${suffix}`, slug: `floors-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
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

test("a business that has never drawn a room still has one", async () => {
  const floors = await plan();
  expect(floors.map((f) => f.name)).toEqual(["Main"]);
  expect(floors[0]?.tables).toEqual([]);
});

test("the seed runs on every read and still seeds once", async () => {
  const first = await plan();
  const second = await plan();
  expect(second.map((f) => f.id)).toEqual(first.map((f) => f.id));
});

test("a table lands on a floor without anybody choosing one", async () => {
  const made = await json<{ table: TableRow }>(
    await post("/api/pos/tables", { name: "6", seats: 4 }),
  );
  expect(made.table.name).toBe("6");

  const floors = await plan();
  expect(floors[0]?.tables.map((t) => t.name)).toEqual(["6"]);
});

test("two tables cannot share a name", async () => {
  const res = await post("/api/pos/tables", { name: "6" });
  expect(res.status).toBe(409);
});

/**
 * A table made without a position goes somewhere free.
 *
 * Every one created through the API landed at the corner, on top of the last,
 * so a room set up that way was one stack to pull apart before the plan meant
 * anything. A position that is sent is still where it goes.
 */
test("a new table takes the next free place on the plan, not the corner", async () => {
  const first = (await plan())[0]?.tables.find((t) => t.name === "6");
  const next = await json<{ table: TableRow }>(
    await post("/api/pos/tables", { name: "6a" }),
  );
  const overlaps = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.abs(a.x - b.x) < 800 && Math.abs(a.y - b.y) < 800;
  if (!first) throw new Error("no table");
  expect(overlaps(first, next.table)).toBe(false);
  expect(next.table.x).toBeGreaterThan(0);

  const placed = await json<{ table: TableRow }>(
    await post("/api/pos/tables", { name: "6b", x: 5000, y: 6000 }),
  );
  expect([placed.table.x, placed.table.y]).toEqual([5000, 6000]);

  const third = await json<{ table: TableRow }>(
    await post("/api/pos/tables", { name: "6c" }),
  );
  expect(overlaps(third.table, first)).toBe(false);
  expect(overlaps(third.table, next.table)).toBe(false);
  expect(overlaps(third.table, placed.table)).toBe(false);

  // Taken back out, so the rest of the room reads as it did.
  await db
    .delete(tables)
    .where(
      and(
        eq(tables.organizationId, orgId),
        inArray(tables.name, ["6a", "6b", "6c"]),
      ),
    );
});

test("the arrangement saves in one request, not one per table", async () => {
  await post("/api/pos/tables", { name: "7" });
  const before = (await plan())[0]?.tables ?? [];

  const moved = await put("/api/pos/tables/positions", {
    tables: before.map((table, i) => ({
      id: table.id,
      x: 1000 + i * 500,
      y: 2000,
      rotation: 45,
      shape: "circle",
    })),
  });
  expect(moved.status).toBe(200);

  const after = (await plan())[0]?.tables ?? [];
  expect(after.map((t) => t.y)).toEqual(before.map(() => 2000));
  expect(after.every((t) => t.shape === "circle")).toBe(true);
  expect(after.every((t) => t.rotation === 45)).toBe(true);
});

test("a table cannot be dragged off the plan", async () => {
  const table = (await plan())[0]?.tables[0];
  if (!table) throw new Error("no table");

  await put("/api/pos/tables/positions", {
    tables: [{ id: table.id, x: 99_999, y: -40 }],
  });

  const after = (await plan())[0]?.tables.find((t) => t.id === table.id);
  // Ten thousandths of the plan, clamped at both ends — a table saved off the
  // edge is a table nobody can tap.
  expect(after?.x).toBe(10_000);
  expect(after?.y).toBe(0);
});

test("a sale sits on several tables at once", async () => {
  const tables = (await plan())[0]?.tables ?? [];
  const [first, second] = tables;
  if (!first || !second) throw new Error("the room needs two tables");

  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1" }),
  );

  // The party of twelve across three four-tops: one bill, several tables. The
  // column this replaced could not say it.
  const seated = await json<{ tableIds: string[] }>(
    await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, {
      tableIds: [first.id, second.id],
    }),
  );
  expect(seated.tableIds).toHaveLength(2);

  // Sent whole, so moving a party onto one table is one request and one state
  // rather than an add and a remove somebody can land between.
  const moved = await json<{ tableIds: string[] }>(
    await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, {
      tableIds: [first.id],
    }),
  );
  expect(moved.tableIds).toEqual([first.id]);
});

/*
 * A table taken off the floor seats nobody.
 *
 * The waiting list asked whether a table was still in use and seating did not,
 * so a till that had not been reloaded put a party on a table that was gone.
 */
test("a table switched off cannot be sat at", async () => {
  const room = (await plan())[0]?.tables ?? [];
  const spare = room[room.length - 1];
  if (!spare) throw new Error("the room has no tables");
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1" }),
  );

  await db.update(tables).set({ active: false }).where(eq(tables.id, spare.id));
  try {
    const res = await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, {
      tableIds: [spare.id],
    });
    expect(res.status, "a switched-off table was sat at").toBe(404);
  } finally {
    await db
      .update(tables)
      .set({ active: true })
      .where(eq(tables.id, spare.id));
  }
});

test("a table from another business is refused before anything moves", async () => {
  const tables = (await plan())[0]?.tables ?? [];
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1" }),
  );

  const res = await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, {
    tableIds: [tables[0]?.id ?? "", crypto.randomUUID()],
  });
  expect(res.status).toBe(404);

  // And the good one in the same list did not quietly take effect.
  const after = await json<{ tableIds: string[] }>(
    await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, { tableIds: [] }),
  );
  expect(after.tableIds).toEqual([]);
});

test("a table knows whether somebody is sitting at it, without a column", async () => {
  // Its own table. The tests above leave sales seated, and reusing one of
  // those would assert on whatever the previous test happened to leave behind.
  const made = await json<{ table: TableRow }>(
    await post("/api/pos/tables", { name: `empty-${suffix}` }),
  );
  const first = made.table;

  const atFirst = (await plan())[0]?.tables.find((t) => t.id === first.id);
  expect(atFirst?.sale).toBeNull();

  const ticket = await json<{ ticket: { id: string; number: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1" }),
  );
  await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, {
    tableIds: [first.id],
  });

  const seated = (await plan())[0]?.tables.find((t) => t.id === first.id);
  expect(seated?.sale?.ticketId).toBe(ticket.ticket.id);
  expect(seated?.sale?.number).toBe(ticket.ticket.number);

  // Freed by the sale leaving, not by anybody remembering to set a status —
  // which is the failure a stored column has and this does not.
  await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, { tableIds: [] });
  const freed = (await plan())[0]?.tables.find((t) => t.id === first.id);
  expect(freed?.sale).toBeNull();
});

/**
 * A number the till could not read is refused, not replaced with a default.
 *
 * `["1"]` for a group's most choices was stored as no limit, and a modifier's
 * price sent as a list as nothing at all — the counter then sells the extra
 * shot free, and every check after it agrees with itself.
 */
test("an unreadable number on the till's set-up is refused, not defaulted", async () => {
  const group = await json<{ group: { id: string } }>(
    await post("/api/pos/modifier-groups", { name: `Milk ${suffix}` }),
  );
  for (const [path, body] of [
    ["/api/pos/floors", { name: `F ${suffix}`, position: {} }],
    ["/api/pos/order-types", { name: `O ${suffix}`, position: ["1"] }],
    ["/api/pos/tables", { name: `T ${suffix}`, seats: [] }],
    ["/api/pos/modifier-groups", { name: `G ${suffix}`, maxChoices: ["1"] }],
    ["/api/pos/modifier-groups", { name: `H ${suffix}`, prompt: {} }],
    [
      `/api/pos/modifier-groups/${group.group.id}/modifiers`,
      { name: `Oat ${suffix}`, priceCents: ["150"] },
    ],
  ] as const) {
    const res = await post(path, body);
    expect([path, res.status]).toEqual([path, 400]);
  }
  const capped = await json<{ group: { maxChoices: number | null } }>(
    await post("/api/pos/modifier-groups", {
      name: `Capped ${suffix}`,
      maxChoices: 1,
    }),
  );
  expect(capped.group.maxChoices).toBe(1);
});

/**
 * An edit sent the wrong shape is refused, and what was stored stays.
 *
 * A table's seats sent as a list was dropped from the patch, the rename beside
 * it went through and the edit answered 200; a group's prompt sent as an
 * object did the same. Absent still
 * means "leave it alone", and null still clears.
 */
test("an edit with a wrongly typed value is refused and changes nothing", async () => {
  const made = await json<{ table: { id: string } }>(
    await post("/api/pos/tables", { name: `W ${suffix}`, seats: 4 }),
  );
  for (const body of [
    { name: "Renamed", seats: [] },
    { name: "Renamed", seats: "four" },
    { name: {}, seats: 6 },
  ]) {
    const res = await patch(`/api/pos/tables/${made.table.id}`, body);
    expect([body, res.status]).toEqual([body, 400]);
  }
  const [table] = await db
    .select()
    .from(tables)
    .where(eq(tables.id, made.table.id));
  expect(table?.seats).toBe(4);
  expect(table?.name).toBe(`W ${suffix}`);

  const ok = await patch(`/api/pos/tables/${made.table.id}`, { seats: null });
  expect(ok.status).toBe(200);

  const group = await json<{ group: { id: string } }>(
    await post("/api/pos/modifier-groups", {
      name: `Syrup ${suffix}`,
      prompt: "Which syrup?",
      maxChoices: 2,
    }),
  );
  for (const body of [
    { name: "Renamed", prompt: {} },
    { name: "Renamed", maxChoices: ["1"] },
  ]) {
    const res = await patch(`/api/pos/modifier-groups/${group.group.id}`, body);
    expect([body, res.status]).toEqual([body, 400]);
  }
  const [stored] = await db
    .select()
    .from(modifierGroups)
    .where(eq(modifierGroups.id, group.group.id));
  expect(stored?.name).toBe(`Syrup ${suffix}`);
  expect(stored?.prompt).toBe("Which syrup?");
  expect(stored?.maxChoices).toBe(2);
});

/**
 * Leaving the tables out is not "no tables".
 *
 * The set is sent whole, and a body without it read as empty: the party
 * unseated and a 200, from a request that may have meant something else. An
 * empty list still unseats them.
 */
test("seating a sale without the tables is refused, not read as unseating it", async () => {
  // A free table: an earlier test may have left a party sitting at the first.
  const first = ((await plan())[0]?.tables ?? []).find((t) => !t.sale);
  if (!first) throw new Error("the room needs a free table");
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1" }),
  );
  const seated = await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, {
    tableIds: [first.id],
  });
  expect(seated.status).toBe(200);

  const res = await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, {});
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("tableIds");
  const still = (await plan())[0]?.tables.find((t) => t.id === first.id);
  expect(still?.sale?.ticketId).toBe(ticket.ticket.id);

  const cleared = await put(`/api/pos/tickets/${ticket.ticket.id}/tables`, {
    tableIds: [],
  });
  expect(cleared.status).toBe(200);
});

/**
 * A table moved by its x alone keeps the rest of where it was.
 *
 * What a row left out took the create's defaults — the top of the plan, 800
 * square, unrotated — and the 200 said it had moved.
 */
test("a table moved by one coordinate keeps the others", async () => {
  const table = (await plan())[0]?.tables[0];
  if (!table) throw new Error("no table");
  await put("/api/pos/tables/positions", {
    tables: [{ id: table.id, x: 1200, y: 3400, rotation: 90 }],
  });
  await put("/api/pos/tables/positions", {
    tables: [{ id: table.id, x: 5000 }],
  });
  const after = (await plan())[0]?.tables.find((t) => t.id === table.id);
  expect(after?.x).toBe(5000);
  expect(after?.y).toBe(3400);
  expect(after?.rotation).toBe(90);
});

/**
 * An emptied name beside another change is refused, as it is alone.
 *
 * It was skipped and the rest saved with a 200, so a rename that had been
 * cleared by mistake looked saved and kept the old name.
 */
test("an emptied name beside another change is refused by name", async () => {
  const [floor] = await plan();
  const table = floor?.tables[0];
  if (!floor || !table) throw new Error("no floor or table");
  const group = await json<{ group: { id: string } }>(
    await post("/api/pos/modifier-groups", { name: `Blank ${suffix}` }),
  );
  for (const [path, body] of [
    [`/api/pos/floors/${floor.id}`, { name: "  ", position: 3 }],
    [`/api/pos/tables/${table.id}`, { name: "", seats: 4 }],
    [`/api/pos/modifier-groups/${group.group.id}`, { name: "", position: 2 }],
  ] as const) {
    const res = await patch(path, body);
    expect([path, res.status]).toEqual([path, 400]);
    expect((await json<{ error: string }>(res)).error).toContain("name");
  }
  const after = (await plan())[0]?.tables.find((t) => t.id === table.id);
  expect(after?.name).toBe(table.name);
});

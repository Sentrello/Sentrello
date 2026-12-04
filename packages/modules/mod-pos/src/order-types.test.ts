import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";

/**
 * How a sale is served, as configuration rather than as a word in a column.
 *
 * The thing being protected here is not any one flag. It is that the till asks
 * the business how it sells, once, and every later decision reads that answer
 * instead of re-deriving it — which is the fault the reference systems show
 * when their split-check rule, their table-freeing rule and their routing rule
 * each work out "is this dine-in?" independently and drift apart.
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

interface Row {
  id: string;
  code: string;
  name: string;
  active: boolean;
  isDefault: boolean;
  showsGuestCount: boolean;
  showsTableSelection: boolean;
  consolidatesLines: boolean;
  prepaid: boolean;
}

const list = async (): Promise<Row[]> =>
  (await json<{ orderTypes: Row[] }>(await get("/api/pos/order-types")))
    .orderTypes;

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
    email: `order-types-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Order types ${suffix}`, slug: `order-types-${suffix}` },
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

test("a business that has never been asked gets five types, not none", async () => {
  const rows = await list();
  expect(rows.map((r) => r.code)).toEqual([
    "counter",
    "takeaway",
    "eat_in",
    "delivery",
    "tab",
  ]);
  // Exactly one default, or a till has to guess on every ticket.
  expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
  expect(rows.find((r) => r.isDefault)?.code).toBe("counter");
});

test("the seed runs on every read and still only seeds once", async () => {
  const first = await list();
  const second = await list();
  expect(second).toHaveLength(first.length);
  expect(second.map((r) => r.id)).toEqual(first.map((r) => r.id));
});

/** Every behaviour flag, so this test cannot pass on a lucky subset. */
const FLAGS = [
  "showsTableSelection",
  "showsGuestCount",
  "firesToKitchen",
  "prepaid",
  "closesOnPayment",
  "requiresCustomer",
  "isDelivery",
  "asksForHereOrToGo",
  "preAuthorises",
  "isTab",
  "allowsSeats",
  "consolidatesLines",
] as const;

test("the flags describe behaviour, and no two defaults behave alike", async () => {
  const rows = await list();
  // The rule the comment in order-types.ts states: no row exists because of a
  // trade. Two rows with identical behaviour are two things to keep in step for
  // no gain, which is why there is no separate "retail".
  //
  // All twelve flags, because the first version of this compared four and
  // passed Counter, Takeaway and Delivery off as one shape — a test that holds
  // a rule on a subset is a test that will approve the row it exists to refuse.
  const shapes = rows.map((row) =>
    FLAGS.map(
      (flag) => (row as unknown as Record<string, boolean>)[flag],
    ).join(),
  );
  expect(new Set(shapes).size).toBe(shapes.length);
});

test("a ticket rung with no type gets the default, and records both halves", async () => {
  const made = await json<{
    ticket: { id: string; orderType: string; orderTypeId: string | null };
  }>(await post("/api/pos/tickets", {}));

  const rows = await list();
  const fallback = rows.find((r) => r.isDefault);
  // The id is the live link and the code is the snapshot. Both, because a shop
  // that renames Takeaway to Collection in June must not change what a receipt
  // from March says it was.
  expect(made.ticket.orderTypeId).toBe(fallback?.id ?? "");
  expect(made.ticket.orderType).toBe("counter");
});

test("a ticket can be rung by id or by the code an offline queue held", async () => {
  const rows = await list();
  const eatIn = rows.find((r) => r.code === "eat_in");
  if (!eatIn) throw new Error("no eat_in type");

  const byId = await json<{ ticket: { orderType: string } }>(
    await post("/api/pos/tickets", { orderType: eatIn.id }),
  );
  expect(byId.ticket.orderType).toBe("eat_in");

  // A till that sold through an outage replays what it held, which is whatever
  // the screen had yesterday — a code, not an id.
  const byCode = await json<{ ticket: { orderType: string } }>(
    await post("/api/pos/tickets", { orderType: "eat_in" }),
  );
  expect(byCode.ticket.orderType).toBe("eat_in");
});

test("a type this business does not have is refused, not sold under", async () => {
  const res = await post("/api/pos/tickets", { orderType: "kerbside" });
  expect(res.status).toBe(400);
});

test("the guest count is kept only where somebody actually sat down", async () => {
  const rows = await list();
  const eatIn = rows.find((r) => r.code === "eat_in");
  const counter = rows.find((r) => r.code === "counter");
  if (!eatIn || !counter) throw new Error("missing seed types");

  const sat = await json<{ ticket: { guests: number | null } }>(
    await post("/api/pos/tickets", { orderType: eatIn.id, guests: 4 }),
  );
  expect(sat.ticket.guests).toBe(4);

  // A counter's answer is always one person holding a card, so a guest count
  // sent at a counter is a screen sending a field it should not have.
  const stood = await json<{ ticket: { guests: number | null } }>(
    await post("/api/pos/tickets", { orderType: counter.id, guests: 4 }),
  );
  expect(stood.ticket.guests).toBeNull();
});

test("adding kerbside pickup is a setting, not a release", async () => {
  const made = await json<{ orderType: Row }>(
    await post("/api/pos/order-types", {
      name: "Kerbside pickup",
      requiresCustomer: true,
      prepaid: true,
      firesToKitchen: true,
    }),
  );
  // The code is derived from the name, once, and never follows it again.
  expect(made.orderType.code).toBe("kerbside_pickup");

  const sold = await json<{ ticket: { orderType: string } }>(
    await post("/api/pos/tickets", { orderType: made.orderType.id }),
  );
  expect(sold.ticket.orderType).toBe("kerbside_pickup");

  const renamed = await json<{ orderType: Row }>(
    await patch(`/api/pos/order-types/${made.orderType.id}`, {
      name: "Collection",
    }),
  );
  expect(renamed.orderType.name).toBe("Collection");
  expect(renamed.orderType.code).toBe("kerbside_pickup");
});

test("turning one off leaves March alone", async () => {
  const rows = await list();
  const delivery = rows.find((r) => r.code === "delivery");
  if (!delivery) throw new Error("no delivery type");

  const sold = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { orderType: delivery.id }),
  );

  await patch(`/api/pos/order-types/${delivery.id}`, { active: false });

  // Off, not gone: the ticket still resolves to the row it was rung under.
  const after = await list();
  expect(after.find((r) => r.id === delivery.id)?.active).toBe(false);
  expect(sold.ticket.id).toBeTruthy();

  // And a new sale reaching for the code of a type that is off is a screen
  // nobody reloaded, which is worth refusing rather than selling under.
  expect(
    (await post("/api/pos/tickets", { orderType: "delivery" })).status,
  ).toBe(400);
  // By id as well, which is what the screen sends: found by id, a type that
  // is off was still sold under.
  expect(
    (await post("/api/pos/tickets", { orderType: delivery.id })).status,
    "a switched-off type was sold under by id",
  ).toBe(400);

  await patch(`/api/pos/order-types/${delivery.id}`, { active: true });
});

test("the last one cannot be switched off", async () => {
  const rows = await list();
  const live = rows.filter((r) => r.active);
  for (const row of live.slice(1)) {
    await patch(`/api/pos/order-types/${row.id}`, { active: false });
  }

  const last = live[0];
  if (!last) throw new Error("nothing was active");
  const res = await patch(`/api/pos/order-types/${last.id}`, { active: false });
  // A till with nothing to sell under is a till that cannot open a ticket, and
  // the screen that did it would have looked like it worked.
  expect(res.status).toBe(409);

  for (const row of live.slice(1)) {
    await patch(`/api/pos/order-types/${row.id}`, { active: true });
  }
});

test("exactly one default survives being moved", async () => {
  const rows = await list();
  const takeaway = rows.find((r) => r.code === "takeaway");
  if (!takeaway) throw new Error("no takeaway type");

  await patch(`/api/pos/order-types/${takeaway.id}`, { isDefault: true });

  const after = await list();
  expect(after.filter((r) => r.isDefault).map((r) => r.code)).toEqual([
    "takeaway",
  ]);
});

test("an edit of the wrong type is refused by name, not answered 200 and dropped", async () => {
  const [type] = await list();
  if (!type) throw new Error("no order type");
  for (const [field, value] of [
    ["prepaid", "yes"],
    ["active", {}],
    ["name", []],
    ["position", ["3"]],
    ["isDefault", 1],
  ] as const) {
    const res = await patch(`/api/pos/order-types/${type.id}`, {
      [field]: value,
    });
    expect(res.status, field).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const after = (await list()).find((t) => t.id === type.id);
  expect(after).toEqual(type);
});

/**
 * The usual way moves by being given to another.
 *
 * `isDefault: false` was answered 200 and changed nothing, because there is
 * always exactly one.
 */
test("taking the usual way off one is refused, not answered 200", async () => {
  const usual = (await list()).find((r) => r.isDefault);
  if (!usual) throw new Error("no default");
  const res = await patch(`/api/pos/order-types/${usual.id}`, {
    isDefault: false,
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("isDefault");
  expect((await list()).find((r) => r.isDefault)?.id).toBe(usual.id);
});

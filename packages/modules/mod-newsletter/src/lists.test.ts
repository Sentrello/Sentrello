import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import newsletter from "./index";
import { lists, subscribers, subscriptions } from "./schema";

/**
 * The subscriber list: search, filter, and now sort.
 *
 * Sorting is tested alongside the organization filter deliberately, rather
 * than each on its own — an ordering clause is exactly where a scoped query
 * has lost its scope before.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `lists-api-${suffix}@example.test`;

const app = registerForTest(newsletter);

let orgId: string;
let headers: Headers;
let listId: string;

const OTHER_ORG = `other-org-${suffix}`;

beforeAll(async () => {
  // The other business has to be a real one: since 2026-09-27 every
  // organization_id in this module's tables has a foreign key behind it.
  await makeOrganization(OTHER_ORG);
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Lists API ${suffix}`, slug: `lists-api-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Three subscribers, deliberately out of every ordering this could produce,
  // so a test reading them back sorted cannot pass by accident of insertion
  // order. Cid is blocklisted and Amy is on a list of her own, so the two
  // filters this endpoint already had have something to hold onto.
  const [bea, amy, cid] = await db
    .insert(subscribers)
    .values([
      {
        organizationId: orgId,
        email: `bea-${suffix}@reader.test`,
        name: "Bea",
        token: `t-bea-${suffix}`,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        organizationId: orgId,
        email: `amy-${suffix}@reader.test`,
        name: "Amy",
        token: `t-amy-${suffix}`,
        createdAt: new Date("2026-01-03T00:00:00Z"),
      },
      {
        organizationId: orgId,
        email: `cid-${suffix}@reader.test`,
        name: "Cid",
        token: `t-cid-${suffix}`,
        status: "blocklisted",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
    ])
    .returning();
  if (!bea || !amy || !cid) throw new Error("no subscribers");

  const [list] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Filter test ${suffix}`,
      publicKey: `k-filter-${suffix}`,
      createdAt: new Date("2026-01-04T00:00:00Z"),
    })
    .returning();
  if (!list) throw new Error("no list");
  listId = list.id;
  await db.insert(subscriptions).values({
    organizationId: orgId,
    subscriberId: amy.id,
    listId: list.id,
  });

  // Another business's subscriber, worth sorting to the very top by every
  // field this endpoint offers — if sorting ever widens the query past its
  // organization filter, this is the row that would show up first.
  await db.insert(subscribers).values({
    organizationId: OTHER_ORG,
    email: `aaa-${suffix}@reader.test`,
    name: "AAA not yours",
    token: `t-other-${suffix}`,
    createdAt: new Date("2026-01-04T00:00:00Z"),
  });

  // Three lists, deliberately out of every ordering this could produce, for
  // the lists endpoint's own sort/search/paging — the same shape the
  // subscribers and campaigns endpoints already have. "Filter test" above
  // stays for the existing `listId` filter test; these three, plus it, are
  // what "no parameters" and "sorted by name" read back.
  await db.insert(lists).values([
    {
      organizationId: orgId,
      name: `Bea list ${suffix}`,
      publicKey: `k-bea-${suffix}`,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    },
    {
      organizationId: orgId,
      name: `Amy list ${suffix}`,
      publicKey: `k-amy-${suffix}`,
      tags: ["outdoors"],
      createdAt: new Date("2026-01-03T00:00:00Z"),
    },
    {
      organizationId: orgId,
      name: `Cid list ${suffix}`,
      publicKey: `k-cid-${suffix}`,
      createdAt: new Date("2026-01-02T00:00:00Z"),
    },
  ]);

  // Another business's list, named to sort first alphabetically and to match
  // the same search term ours share — the row that would show up if sorting
  // or search ever widened the query past its organization filter.
  await db.insert(lists).values({
    organizationId: OTHER_ORG,
    name: `AAA list not yours ${suffix}`,
    publicKey: `k-other-list-${suffix}`,
    createdAt: new Date("2026-01-05T00:00:00Z"),
  });
});

afterAll(async () => {
  await dropOrganization(OTHER_ORG);
  await db.delete(subscriptions).where(eq(subscriptions.organizationId, orgId));
  await db.delete(lists).where(eq(lists.organizationId, orgId));
  await db.delete(lists).where(eq(lists.organizationId, OTHER_ORG));
  await db.delete(subscribers).where(eq(subscribers.organizationId, orgId));
  await db.delete(subscribers).where(eq(subscribers.organizationId, OTHER_ORG));

  const { schema } = await import("@sentrello/db");
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

test("with no parameters, subscribers come back email ascending", async () => {
  const res = await app.request("http://localhost/api/newsletter/subscribers", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { subscribers: { email: string }[] };
  const emails = body.subscribers.map((s) => s.email);
  expect(emails).toEqual([...emails].sort());
});

test("subscribers can be sorted by when they joined, newest first", async () => {
  const res = await app.request(
    "http://localhost/api/newsletter/subscribers?sort=createdAt&order=desc",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { subscribers: { createdAt: string }[] };
  const dates = body.subscribers.map((s) => s.createdAt);
  expect(dates).toEqual([...dates].sort().reverse());
});

test("a prototype property is not a sort field either", async () => {
  // `{}["constructor"]` is `Object`, not undefined — a `??` fallback never
  // sees it. This has to fall back to the default ordering (email ascending)
  // exactly like an unknown field does, not hand a function to the query
  // builder.
  const res = await app.request(
    "http://localhost/api/newsletter/subscribers?sort=constructor",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { subscribers: { email: string }[] };
  const emails = body.subscribers.map((s) => s.email);
  expect(emails).toEqual([...emails].sort());
});

test("a prototype property still honours the order it was asked for", async () => {
  // The fallback goes through the map (`sortFields.email`, built with
  // `direction` already applied) rather than a hard-coded `asc(...)` — so an
  // unknown sort key paired with order=desc still reverses, instead of the
  // order silently reverting to ascending along with the field.
  const res = await app.request(
    "http://localhost/api/newsletter/subscribers?sort=constructor&order=desc",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { subscribers: { email: string }[] };
  const emails = body.subscribers.map((s) => s.email);
  expect(emails).toEqual([...emails].sort().reverse());
});

test("listId and status filter the same way they always did", async () => {
  const byList = await app.request(
    `http://localhost/api/newsletter/subscribers?listId=${listId}`,
    { headers },
  );
  expect(byList.status).toBe(200);
  const listBody = (await byList.json()) as {
    subscribers: { email: string }[];
  };
  expect(listBody.subscribers.map((s) => s.email)).toEqual([
    `amy-${suffix}@reader.test`,
  ]);

  const byStatus = await app.request(
    "http://localhost/api/newsletter/subscribers?status=blocklisted",
    { headers },
  );
  expect(byStatus.status).toBe(200);
  const statusBody = (await byStatus.json()) as {
    subscribers: { email: string }[];
  };
  expect(statusBody.subscribers.map((s) => s.email)).toEqual([
    `cid-${suffix}@reader.test`,
  ]);
});

test("sorting and searching hold the organization filter", async () => {
  const res = await app.request(
    `http://localhost/api/newsletter/subscribers?sort=email&order=asc&q=${suffix}`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    subscribers: { email: string; organizationId: string }[];
  };
  expect(body.subscribers.length).toBeGreaterThan(0);
  for (const person of body.subscribers) {
    expect(person.organizationId).toBe(orgId);
  }
  // Every one of ours matches the search; the other business's row — which
  // would sort first alphabetically — must never appear.
  expect(body.subscribers.some((s) => s.email.startsWith("aaa-"))).toBe(false);
});

// --- the lists endpoint itself ------------------------------------------------

test("the lists endpoint is paged: lists and a total", async () => {
  const res = await app.request("http://localhost/api/newsletter/lists", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { lists: unknown[]; total: number };
  expect(Array.isArray(body.lists)).toBe(true);
  expect(body.total).toBe(4);
});

test("with no parameters, lists come back name ascending — the endpoint's old default", async () => {
  const res = await app.request("http://localhost/api/newsletter/lists", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { lists: { name: string }[] };
  expect(body.lists.map((l) => l.name)).toEqual([
    `Amy list ${suffix}`,
    `Bea list ${suffix}`,
    `Cid list ${suffix}`,
    `Filter test ${suffix}`,
  ]);
});

test("lists can be sorted by when they were made, newest first", async () => {
  const res = await app.request(
    "http://localhost/api/newsletter/lists?sort=createdAt&order=desc",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { lists: { name: string }[] };
  expect(body.lists.map((l) => l.name)).toEqual([
    `Filter test ${suffix}`,
    `Amy list ${suffix}`,
    `Cid list ${suffix}`,
    `Bea list ${suffix}`,
  ]);
});

test("lists can be searched by name", async () => {
  const res = await app.request("http://localhost/api/newsletter/lists?q=Amy", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { lists: { name: string }[] };
  expect(body.lists.map((l) => l.name)).toEqual([`Amy list ${suffix}`]);
});

test("lists can be searched by tag, not just by name", async () => {
  const res = await app.request(
    "http://localhost/api/newsletter/lists?q=outdoors",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { lists: { name: string }[] };
  expect(body.lists.map((l) => l.name)).toEqual([`Amy list ${suffix}`]);
});

test("a prototype property is not a sort field either", async () => {
  // `{}["constructor"]` is `Object`, not undefined — a `??` fallback never
  // sees it. This has to fall back to the default ordering (name ascending)
  // exactly like an unknown field does, not hand a function to the query
  // builder.
  const res = await app.request(
    "http://localhost/api/newsletter/lists?sort=constructor",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { lists: { name: string }[] };
  expect(body.lists.map((l) => l.name)).toEqual([
    `Amy list ${suffix}`,
    `Bea list ${suffix}`,
    `Cid list ${suffix}`,
    `Filter test ${suffix}`,
  ]);
});

test("a prototype property still honours the order it was asked for", async () => {
  // The fallback goes through the map (`sortFields.name`, built with
  // `direction` already applied) rather than a hard-coded `asc(...)` — so an
  // unknown sort key paired with order=desc still reverses, instead of the
  // order silently reverting to ascending along with the field.
  const res = await app.request(
    "http://localhost/api/newsletter/lists?sort=constructor&order=desc",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { lists: { name: string }[] };
  expect(body.lists.map((l) => l.name)).toEqual([
    `Filter test ${suffix}`,
    `Cid list ${suffix}`,
    `Bea list ${suffix}`,
    `Amy list ${suffix}`,
  ]);
});

test("sorting and searching hold the organization filter", async () => {
  const res = await app.request(
    "http://localhost/api/newsletter/lists?sort=name&order=asc&q=list",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    lists: { name: string; organizationId: string }[];
  };
  expect(body.lists.map((l) => l.name)).toEqual([
    `Amy list ${suffix}`,
    `Bea list ${suffix}`,
    `Cid list ${suffix}`,
  ]);
  for (const list of body.lists) {
    expect(list.organizationId).toBe(orgId);
  }
  // The other business's list matches "list" too, and sorts before all three
  // of ours by name — it must never appear.
  expect(body.lists.some((l) => l.name.startsWith("AAA"))).toBe(false);
});

/**
 * Correcting a typed address, which the editor offered and the route ignored.
 *
 * The subscriber editor has had an Email field since it was written, and
 * `PATCH` looked at `name`, `status` and `attribs` and nothing else. So
 * fixing `marat@` to `marta@` filled in a form, pressed Save, closed the
 * panel and changed nothing — the worst shape of bug, because the screen
 * said it had worked.
 */
test("correcting somebody's address saves it, and cannot collide", async () => {
  const [person] = await db
    .insert(subscribers)
    .values({
      organizationId: orgId,
      email: `typo-${suffix}@reader.test`,
      name: "Marat",
      token: `t-typo-${suffix}`,
    })
    .returning();
  if (!person) throw new Error("no subscriber");

  const fixed = await app.request(
    `http://localhost/api/newsletter/subscribers/${person.id}`,
    {
      method: "PATCH",
      headers,
      // Upper case on the way in, because an address is one address however
      // it is typed and the unique index is on the lower-cased one.
      body: JSON.stringify({ email: `Marta-${suffix}@Reader.test` }),
    },
  );
  expect(fixed.status).toBe(200);
  const [after] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(after?.email).toBe(`marta-${suffix}@reader.test`);

  // And renaming somebody onto an address already on the books is a merge,
  // which this is not — it must not read as a save that worked.
  const clash = await app.request(
    `http://localhost/api/newsletter/subscribers/${person.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ email: `bea-${suffix}@reader.test` }),
    },
  );
  expect(clash.status).toBe(409);

  const nonsense = await app.request(
    `http://localhost/api/newsletter/subscribers/${person.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ email: "not an address" }),
    },
  );
  expect(nonsense.status).toBe(400);
});

/**
 * A switch is true or false. `{}` for "ask for a name" was read as false and
 * stored, so the sign-up form lost its name box and nothing said why.
 */
test("a list's switches refuse anything but true or false", async () => {
  const refused = await app.request("http://localhost/api/newsletter/lists", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Switch list ${suffix}`, askName: {} }),
  });
  expect(refused.status).toBe(400);
  const made = await app.request("http://localhost/api/newsletter/lists", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Switch list ${suffix}` }),
  });
  const { list } = (await made.json()) as {
    list: { id: string; askName: boolean };
  };
  expect(list.askName).toBe(true);
  const edited = await app.request(
    `http://localhost/api/newsletter/lists/${list.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ askName: ["no"] }) },
  );
  expect(edited.status).toBe(400);
});

test("a choice, a name, tags or attributes of the wrong kind are refused, not defaulted or dropped", async () => {
  const send = (method: string, path: string, body: unknown) =>
    app.request(`http://localhost${path}`, {
      method,
      headers,
      body: JSON.stringify(body),
    });

  // Made private and single opt-in when it asked for neither: "pubic" was a
  // typo of public, and `{}` is not double.
  for (const wrong of [
    { name: `Typo ${suffix}`, visibility: "pubic" },
    { name: `Typo ${suffix}`, optin: {} },
    { name: `Typo ${suffix}`, tags: "vip" },
  ]) {
    const res = await send("POST", "/api/newsletter/lists", wrong);
    expect(res.status, JSON.stringify(wrong)).toBe(400);
  }

  const before = await db.select().from(lists).where(eq(lists.id, listId));
  for (const wrong of [
    { visibility: ["public"] },
    { optin: "triple" },
    { name: [] },
    { tags: {} },
  ]) {
    const res = await send("PATCH", `/api/newsletter/lists/${listId}`, wrong);
    expect(res.status, JSON.stringify(wrong)).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      Object.keys(wrong)[0] as string,
    );
  }
  const after = await db.select().from(lists).where(eq(lists.id, listId));
  expect(after[0]?.visibility).toBe(before[0]?.visibility);
  expect(after[0]?.tags).toEqual(before[0]?.tags);

  const [someone] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.organizationId, orgId))
    .limit(1);
  if (!someone) throw new Error("no subscriber");
  for (const wrong of [{ status: "blocked" }, { attribs: "vip" }]) {
    const res = await send(
      "PATCH",
      `/api/newsletter/subscribers/${someone.id}`,
      wrong,
    );
    expect(res.status, JSON.stringify(wrong)).toBe(400);
  }
  // Added by hand, a list passed `typeof === "object"` and was kept as the
  // attributes, and a word was dropped with a 201.
  for (const attribs of [["vip"], "vip", 5]) {
    const res = await send("POST", "/api/newsletter/subscribers", {
      email: `attribs-${suffix}@example.test`,
      attribs,
    });
    expect(res.status, JSON.stringify(attribs)).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "attribs",
    );
  }

  // The mail server's numbers and words: `{}` for a port used to keep 587 and
  // answer 200, and "tsl" for tls kept starttls.
  const made = await send("POST", "/api/newsletter/smtp", {
    host: "smtp.example.test",
  });
  expect(made.status).toBe(201);
  const { server } = (await made.json()) as { server: { id: string } };
  for (const wrong of [
    { port: {} },
    { retries: ["3"] },
    { tls: "tsl" },
    { host: [] },
    { fromAddresses: "a@b.test" },
  ]) {
    const res = await send("PATCH", `/api/newsletter/smtp/${server.id}`, wrong);
    expect(res.status, JSON.stringify(wrong)).toBe(400);
  }
});

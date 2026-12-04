import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import seo from "./index";
import { keywords, projects, usage } from "./schema";

/**
 * The two lists this module answers through the shared machinery, exercised
 * as routes: saved keywords (search, the tracked filter, paging) and the
 * usage feed (a date range and an operation, because it is an audit trail
 * and "what did rank checking cost in March" is what a bill asks).
 *
 * The keyword list is project-scoped and a request without a project id
 * still 404s — that refusal is part of the contract, not an accident.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(seo);

let headers: Headers;
let orgId: string;
let projectId: string;

const req = (path: string) =>
  app.request(`http://localhost${path}`, { headers });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_seo",
  );

  const signUp = await signUpAsOwner({
    email: `seolists-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Seo ${suffix}`, slug: `seolists-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [project] = await db
    .insert(projects)
    .values({ organizationId: orgId, name: "Acme", domain: "acme.test" })
    .returning();
  if (!project) throw new Error("could not create the project");
  projectId = project.id;

  await db.insert(keywords).values(
    (
      [
        ["emergency plumber", true, 900],
        ["boiler service", true, 400],
        ["drain unblocking", false, 250],
      ] as const
    ).map(([keyword, tracked, volume]) => ({
      organizationId: orgId,
      projectId,
      keyword,
      tracked,
      volume,
    })),
  );

  const day = 86_400_000;
  await db.insert(usage).values(
    (
      [
        ["serp", 780, 2],
        ["serp", 780, 10],
        ["keyword-ideas", 12_000, 10],
      ] as const
    ).map(([operation, costMicros, daysAgo]) => ({
      organizationId: orgId,
      projectId,
      operation,
      costMicros,
      source: "cloud",
      at: new Date(Date.now() - daysAgo * day),
    })),
  );
});

afterAll(async () => {
  for (const t of [usage, keywords, projects]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("keywords without a project still 404 — the scope is the contract", async () => {
  expect((await req("/api/seo/keywords")).status).toBe(404);
});

test("keywords answer rows and a total, tracked first", async () => {
  const page = (await (
    await req(`/api/seo/keywords?projectId=${projectId}&sort=keyword&order=asc`)
  ).json()) as { keywords: { keyword: string }[]; total: number };
  expect(page.total).toBe(3);
  // Tracked words lead whatever the alphabet says.
  expect(page.keywords.map((k) => k.keyword)).toEqual([
    "boiler service",
    "emergency plumber",
    "drain unblocking",
  ]);
});

test("the tracked filter and the search narrow rows and total together", async () => {
  const tracked = (await (
    await req(`/api/seo/keywords?projectId=${projectId}&tracked=yes`)
  ).json()) as { keywords: unknown[]; total: number };
  expect(tracked.total).toBe(2);

  const searched = (await (
    await req(`/api/seo/keywords?projectId=${projectId}&q=drain`)
  ).json()) as { keywords: { keyword: string }[]; total: number };
  expect(searched.total).toBe(1);
  expect(searched.keywords[0]?.keyword).toBe("drain unblocking");
});

test("keyword pages carry the total for rows the page cannot show", async () => {
  const page = (await (
    await req(`/api/seo/keywords?projectId=${projectId}&page=2&perPage=2`)
  ).json()) as { keywords: unknown[]; total: number };
  expect(page.keywords).toHaveLength(1);
  expect(page.total).toBe(3);
});

test("usage filters by operation and by a date range", async () => {
  const serp = (await (await req("/api/seo/usage?operation=serp")).json()) as {
    usage: unknown[];
    total: number;
  };
  expect(serp.total).toBe(2);

  const day = 86_400_000;
  const iso = (daysAgo: number) =>
    new Date(Date.now() - daysAgo * day).toISOString().slice(0, 10);
  // From five days ago up to yesterday: only the ten-day-old rows fall out.
  const ranged = (await (
    await req(`/api/seo/usage?from=${iso(5)}&to=${iso(0)}`)
  ).json()) as { usage: { operation: string }[]; total: number };
  expect(ranged.total).toBe(1);
  expect(ranged.usage[0]?.operation).toBe("serp");
});

/**
 * Text or a refusal. A site's location sent as `{}` was stored as the words
 * "[object Object]" — and on create the refusal would have been answered as
 * a duplicate, because the catch around the write calls everything one.
 */
test("a site refuses an object or a list where text belongs", async () => {
  const bad = await app.request("http://localhost/api/seo/projects", {
    method: "POST",
    headers,
    body: JSON.stringify({ domain: `shape-${suffix}.test`, location: {} }),
  });
  expect(bad.status).toBe(400);
  const made = await app.request("http://localhost/api/seo/projects", {
    method: "POST",
    headers,
    body: JSON.stringify({ domain: `shape-${suffix}.test` }),
  });
  expect(made.status).toBe(201);
  const { project } = (await made.json()) as { project: { id: string } };
  const edited = await app.request(
    `http://localhost/api/seo/projects/${project.id}`,
    { method: "PUT", headers, body: JSON.stringify({ language: ["en"] }) },
  );
  expect(edited.status).toBe(400);
});

test("a device or a cadence nobody offers is refused, not made desktop or off", async () => {
  // The create's catch called every failure a duplicate site, so a refusal
  // read there would have come back 409; it is read before.
  const bad = await app.request("http://localhost/api/seo/projects", {
    method: "POST",
    headers,
    body: JSON.stringify({ domain: `device-${suffix}.test`, device: "mobil" }),
  });
  expect(bad.status).toBe(400);
  const made = await app.request("http://localhost/api/seo/projects", {
    method: "POST",
    headers,
    body: JSON.stringify({ domain: `device-${suffix}.test`, device: "mobile" }),
  });
  expect(made.status).toBe(201);
  const { project } = (await made.json()) as { project: { id: string } };
  for (const wrong of [
    { device: {} },
    { linkCadence: "fortnightly" },
    { archived: "yes" },
    { contactId: [] },
  ]) {
    const res = await app.request(
      `http://localhost/api/seo/projects/${project.id}`,
      { method: "PUT", headers, body: JSON.stringify(wrong) },
    );
    expect(res.status, JSON.stringify(wrong)).toBe(400);
  }
});

/**
 * A site's address, a keyword's word and its research are fixed.
 *
 * Each is taken on the way in and was answered 200 on the edit and kept as it
 * was, so a caller correcting a domain was told it had. An emptied name, which
 * reached a NOT NULL column, was a 500.
 */
test("a project's domain and a keyword's word sent to their edits are refused", async () => {
  const put = (path: string, body: unknown) =>
    app.request(`http://localhost${path}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
  for (const [field, body] of [
    ["domain", { location: "Leeds", domain: "elsewhere.test" }],
    ["name", { location: "Leeds", name: "  " }],
  ] as const) {
    const res = await put(`/api/seo/projects/${projectId}`, body);
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));
  expect(project?.domain).toBe("acme.test");
  expect(project?.location).not.toBe("Leeds");

  const [keyword] = await db
    .select()
    .from(keywords)
    .where(eq(keywords.projectId, projectId))
    .limit(1);
  if (!keyword) throw new Error("no keyword");
  for (const [field, value] of [
    ["keyword", "something else"],
    ["projectId", crypto.randomUUID()],
    ["volume", 9000],
    ["cluster", "Drains"],
  ] as const) {
    const res = await put(`/api/seo/keywords/${keyword.id}`, {
      tag: "half saved",
      [field]: value,
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const [after] = await db
    .select()
    .from(keywords)
    .where(eq(keywords.id, keyword.id));
  expect(after?.keyword).toBe(keyword.keyword);
  expect(after?.tag).toBe(keyword.tag);
});

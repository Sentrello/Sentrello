import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { newApiKey } from "@sentrello/auth/api-keys";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import seo from "./index";
import { keywords, projects, rankings, settings } from "./schema";

/**
 * An agent, holding a key, asking this instance about its own search data.
 *
 * Three things have to hold or the endpoint is worse than not having one.
 * The key must identify exactly one business and no other — an agent reading
 * a neighbour's keywords is the whole module leaking. The protocol has to be
 * spoken properly, because an agent that cannot complete the handshake never
 * gets as far as a tool. And spending must stay shut until somebody opens it:
 * every other way of buying data here goes through a screen where a person
 * sees the price, and an agent sees nothing.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(seo);
let orgId: string;
let headers: Headers;
let projectId: string;
let keywordId: string;
let key: string;
/** Both businesses this file makes, so neither is left in a shared database. */
const madeOrgs: string[] = [];

/** One JSON-RPC message, over the wire, as an agent would send it. */
async function rpc(body: unknown, bearer = key) {
  const res = await app.request("http://localhost/api/seo/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    body: res.status === 202 ? null : await res.json(),
  };
}

/** A tool call, unwrapped to the structure the tool answered with. */
async function callTool(name: string, args: Record<string, unknown> = {}) {
  const { body } = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return body.result as {
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_seo",
  );

  const signUp = await signUpAsOwner({
    email: `seo-agent-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Agent ${suffix}`, slug: `agent-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  madeOrgs.push(orgId);
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [project] = await db
    .insert(projects)
    .values({
      organizationId: orgId,
      name: `Acme ${suffix}`,
      domain: `acme-${suffix}.test`,
    })
    .returning();
  projectId = project?.id ?? "";

  const [keyword] = await db
    .insert(keywords)
    .values({
      organizationId: orgId,
      projectId,
      keyword: "reclaimed oak table",
      tracked: true,
      volume: 480,
    })
    .returning();
  keywordId = keyword?.id ?? "";

  await db.insert(rankings).values([
    {
      organizationId: orgId,
      keywordId,
      position: 14,
      url: `https://acme-${suffix}.test/tables`,
      checkedAt: new Date("2026-09-01T00:00:00Z"),
    },
    {
      organizationId: orgId,
      keywordId,
      position: 6,
      url: `https://acme-${suffix}.test/tables`,
      checkedAt: new Date("2026-09-20T00:00:00Z"),
    },
  ]);

  const issued = await app.request("http://localhost/api/seo/agent-key", {
    method: "POST",
    headers,
  });
  expect(issued.status).toBe(201);
  key = ((await issued.json()) as { agentKey: string }).agentKey;
});

afterAll(async () => {
  for (const table of [rankings, keywords, projects, settings]) {
    await db.delete(table).where(inArray(table.organizationId, madeOrgs));
  }
  await db
    .delete(schema.member)
    .where(inArray(schema.member.organizationId, madeOrgs));
  await db
    .delete(schema.organizations)
    .where(inArray(schema.organizations.id, madeOrgs));
});

test("the key is shown once, and never read back from the settings screen", async () => {
  expect(key).toMatch(/^srk_[0-9a-f]{32}$/);

  const res = await app.request("http://localhost/api/seo/settings", {
    headers,
  });
  const body = (await res.json()) as Record<string, unknown>;
  expect(body.hasAgentKey).toBe(true);
  expect(body.agentKeyIssuedAt).toBeTruthy();
  // The thing itself is nowhere in the answer, sealed or otherwise.
  expect(JSON.stringify(body)).not.toContain(key);

  // Nor is it stored in the clear.
  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, orgId))
    .limit(1);
  expect(row?.agentKey).toBeTruthy();
  expect(row?.agentKey).not.toBe(key);
});

test("no key, or the wrong key, reads nothing", async () => {
  const anonymous = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "");
  expect(anonymous.status).toBe(401);

  const wrong = await rpc(
    { jsonrpc: "2.0", id: 1, method: "ping" },
    `srk_${"0".repeat(32)}`,
  );
  expect(wrong.status).toBe(401);
});

test("the handshake agrees on a version, or answers with ours", async () => {
  const known = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  expect(known.body.result.protocolVersion).toBe("2025-06-18");
  expect(known.body.result.capabilities.tools).toBeDefined();
  expect(known.body.result.serverInfo.name).toBe("sentrello-seo");

  // A version we do not speak is answered with one we do, rather than agreed
  // to — a client told "yes" about a protocol we have not implemented fails
  // later, on a message it was promised.
  const strange = await rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: "1999-01-01" },
  });
  expect(strange.body.result.protocolVersion).toBe("2025-06-18");
});

test("a notification is not answered", async () => {
  const { status, body } = await rpc({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  expect(status).toBe(202);
  expect(body).toBeNull();
});

test("a batch is answered in kind", async () => {
  const { body } = await rpc([
    { jsonrpc: "2.0", id: "a", method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: "b", method: "ping" },
  ]);
  expect(Array.isArray(body)).toBe(true);
  // Two questions and one statement: two answers.
  expect(body.map((m: { id: string }) => m.id)).toEqual(["a", "b"]);
});

test("a method nobody implements is refused by number, not by silence", async () => {
  const { body } = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "resources/list",
  });
  expect(body.error.code).toBe(-32601);
});

test("the sites and their keywords read back, with the last position found", async () => {
  const sites = await callTool("list_projects");
  const listed = sites.structuredContent as {
    projects: { id: string; domain: string }[];
  };
  expect(listed.projects.map((p) => p.id)).toContain(projectId);

  const listing = await callTool("list_keywords", { projectId });
  const found = (
    listing.structuredContent as {
      keywords: {
        keyword: string;
        volume: number;
        latest: { position: number } | null;
      }[];
    }
  ).keywords;
  expect(found).toHaveLength(1);
  expect(found[0]?.keyword).toBe("reclaimed oak table");
  expect(found[0]?.volume).toBe(480);
  // The newest of the two, not the first or an average.
  expect(found[0]?.latest?.position).toBe(6);

  const history = await callTool("rank_history", { projectId, keywordId });
  const rows = (
    history.structuredContent as { history: { position: number }[] }
  ).history;
  expect(rows.map((r) => r.position)).toEqual([6, 14]);
});

test("the text and the structure say the same thing", async () => {
  // An agent reads the text; anything built on top reads the structure. Two
  // answers that disagree is worse than one.
  const out = await callTool("list_projects");
  expect(JSON.parse(out.content[0]?.text ?? "null")).toEqual(
    out.structuredContent,
  );
});

test("one business's key cannot read another's", async () => {
  const other = await signUpAsOwner({
    email: `seo-other-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Somebody Else",
  });
  const cookie = other.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const theirs = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Other ${suffix}`, slug: `other-${suffix}` },
    headers: theirs,
  });
  if (!org) throw new Error("could not create organization");
  madeOrgs.push(org.id);
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: theirs,
  });

  const issued = await app.request("http://localhost/api/seo/agent-key", {
    method: "POST",
    headers: theirs,
  });
  const theirKey = ((await issued.json()) as { agentKey: string }).agentKey;
  expect(theirKey).not.toBe(key);

  // Their key, our project id, named outright.
  const { body } = await rpc(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_keywords", arguments: { projectId } },
    },
    theirKey,
  );
  expect(body.result.isError).toBe(true);
  expect(body.result.content[0].text).toContain("name a project");
});

test("spending is off until somebody turns it on", async () => {
  const listed = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = listed.body.result.tools.map((t: { name: string }) => t.name);
  expect(names).toContain("list_keywords");
  expect(names).not.toContain("research_keywords");
  expect(names).not.toContain("check_rankings");

  // Called anyway, because a tool that is merely unlisted is not a control.
  const refused = await callTool("research_keywords", {
    projectId,
    seed: "oak tables",
  });
  expect(refused.isError).toBe(true);
  expect(refused.content[0]?.text).toContain("not allowed to spend");

  // Refused before it reaches the provider: nothing was bought.
  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, orgId))
    .limit(1);
  expect(row?.agentMaySpend).toBe(false);
});

test("turning spending on is what makes the paid tools appear", async () => {
  const saved = await app.request("http://localhost/api/seo/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ agentMaySpend: true }),
  });
  expect(saved.status).toBe(200);

  const listed = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = listed.body.result.tools.map((t: { name: string }) => t.name);
  expect(names).toContain("research_keywords");
  expect(names).toContain("check_rankings");

  await app.request("http://localhost/api/seo/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ agentMaySpend: false }),
  });
});

test("revoking takes the permission with it", async () => {
  await app.request("http://localhost/api/seo/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ agentMaySpend: true }),
  });

  const gone = await app.request("http://localhost/api/seo/agent-key", {
    method: "DELETE",
    headers,
  });
  expect(gone.status).toBe(200);

  // The key stops working at the very next request.
  const after = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
  expect(after.status).toBe(401);

  /*
   * And a fresh key does not inherit what the last one was allowed. Issuing
   * one is a second of work; quietly handing the next agent the spending the
   * last one had is a bill nobody agreed to.
   */
  const reissued = await app.request("http://localhost/api/seo/agent-key", {
    method: "POST",
    headers,
  });
  key = ((await reissued.json()) as { agentKey: string }).agentKey;

  const listed = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = listed.body.result.tools.map((t: { name: string }) => t.name);
  expect(names).not.toContain("research_keywords");
});

/**
 * And the ceiling is real.
 *
 * Asked with no key at all, which is the cheapest thing to send and the most
 * expensive thing to answer: every stored key is decrypted and compared
 * before the refusal.
 */
test("a stranger guessing keys is cut off", async () => {
  // No reset needed: the preload gives every test a fresh budget, and the
  // count below is made inside this one on purpose. A limit proved across two
  // `test()` calls is a limit proved by accident.
  let refused = 0;
  for (let i = 0; i < 70; i += 1) {
    const res = await app.request("http://localhost/api/seo/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer not-a-key-${i}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    if (res.status === 429) refused += 1;
  }
  expect(refused).toBeGreaterThan(0);
});

/** A platform API key carrying `{ seo: ["read", "update"] }`, made by this business's owner. */
async function platformKey(): Promise<string> {
  const [owner] = await db
    .select({ userId: schema.member.userId })
    .from(schema.member)
    .where(eq(schema.member.organizationId, orgId));
  if (!owner) throw new Error("no owner");
  const made = newApiKey();
  await db.insert(schema.apiKeys).values({
    organizationId: orgId,
    name: "Script",
    prefix: made.prefix,
    tokenHash: made.hash,
    permissions: { seo: ["read", "update"] },
    createdBy: owner.userId,
  });
  return made.key;
}

test("a platform API key cannot mint the agent key", async () => {
  /*
   * The agent key answers for itself, so one minted by a platform key would
   * outlive that key being revoked and its maker leaving.
   */
  const res = await app.request("http://localhost/api/seo/agent-key", {
    method: "POST",
    headers: {
      authorization: `Bearer ${await platformKey()}`,
      "content-type": "application/json",
    },
  });
  expect(res.status).toBe(403);
});

/*
 * An archived project is not read by naming it, and a module put away is not
 * read at all: the screens went, and a program holding the key read on.
 */
test("an archived project is not read by id, and a module put away answers nothing", async () => {
  const [shelved] = await db
    .insert(projects)
    .values({
      organizationId: orgId,
      name: `Shelved ${suffix}`,
      domain: `shelved-${suffix}.test`,
      archivedAt: new Date(),
    })
    .returning();
  if (!shelved) throw new Error("could not create the project");
  try {
    const named = await callTool("list_keywords", { projectId: shelved.id });
    expect(named.isError, "an archived project was read by id").toBe(true);

    await db
      .insert(schema.moduleState)
      .values({ organizationId: orgId, moduleId: "seo", enabled: false })
      .onConflictDoUpdate({
        target: [
          schema.moduleState.organizationId,
          schema.moduleState.moduleId,
        ],
        set: { enabled: false },
      });
    const away = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_keywords", arguments: { projectId } },
    });
    expect(away.status, "a module put away was read").toBe(403);
  } finally {
    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
    await db.delete(projects).where(eq(projects.id, shelved.id));
  }
});

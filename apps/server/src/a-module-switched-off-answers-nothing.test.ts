import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { requireSession } from "@sentrello/auth/hono";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, sql } from "@sentrello/db";
import { setModuleEnabled } from "@sentrello/db/modules";
import { dropOrganization, dropUsers } from "@sentrello/db/testing";
import crm from "@sentrello/module-crm";
import money from "@sentrello/module-money";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import { loadModules } from "./loader";
import { discoverOptionalModules } from "./optional-modules";

/**
 * A module a business has switched off answers none of its signed-in routes.
 *
 * On a fresh instance the shop, the till, projects, subscriptions and booking
 * are all off: the menu does not offer them and the Modules screen lists them
 * as waiting. Their routes answered regardless. A product, a table, a project
 * and a budget were each created by posting to a module nobody had turned on,
 * because "off" was a fact the menu knew and the routes did not.
 *
 * **Generated, not listed.** The modules are whatever this checkout carries
 * that calls itself optional, and the routes are whatever each one registers,
 * read off the app it registered them on. A module added next year is asked
 * without anybody remembering it here.
 *
 * Three questions, per module:
 *
 * - with nobody having turned it on, every route refuses, and says why;
 * - with it deliberately turned off, the same, and no row this business owns
 *   has changed in any table;
 * - with it turned on, every route is reached, which is what makes the first
 *   two mean anything: a path that never matched refuses for ever.
 *
 * The routes a customer comes through with no session are not asked. Those are
 * `PUBLIC_BY_DESIGN`, each module shuts its own with `putAway`, and
 * `put-away-closes-the-door.test.ts` holds them to it, because a link somebody
 * was already sent has to keep opening.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `module-off-${suffix}@x.test`;
const app = createModuleApp();

let headers: Headers;
let orgId: string;
let optional: SentrelloModule[] = [];
const NOBODY = crypto.randomUUID();

type Route = { method: string; path: string };

/**
 * The routes reachable with no session on purpose, from the list the public
 * sweeps keep. Read by path at run time: it lives with the cross-module suite,
 * which this project's compiler may not reach into.
 */
let PUBLIC_BY_DESIGN = new Set<string>();

/**
 * Routes that carry a credential of their own instead of a session.
 *
 * The gate is asked where the session is read, and these never read one. Each
 * is written down with what answers for it instead, so a new route with no
 * session fails here until somebody has said which of these it is.
 */
const OWN_CREDENTIAL = new Set([
  // A project page somebody was sent, by its token. A link already given out,
  // which a switch must not close.
  "GET /p/:token",
  // A machine with the newsletter's own sending key. The handler asks
  // `putAway` once the key has named the business.
  "POST /api/newsletter/transactional",
  // A machine with the SEO module's own key; asks `putAway` the same way.
  "POST /api/seo/mcp",
  // A back end reporting a conversion with the tracking key; `putAway` again.
  "POST /api/links/track/lead",
  "POST /api/links/track/sale",
]);

/** What a module registers, with the middleware it spreads over a prefix left out. */
function routesOf(module: SentrelloModule): Route[] {
  const own = registerForTest(module) as unknown as { routes: Route[] };
  const seen = new Set<string>();
  return own.routes.filter((r) => {
    // `use` registers under ALL; it is not a route anybody can ask for.
    if (r.method === "ALL") return false;
    const key = `${r.method} ${r.path}`;
    if (seen.has(key) || PUBLIC_BY_DESIGN.has(key)) return false;
    if (OWN_CREDENTIAL.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function ask(route: Route): Promise<{ status: number; code?: string }> {
  // An id nothing has: the gate is asked before the handler looks anything up.
  const path = route.path
    .replace(/:[A-Za-z0-9_]+(\{[^}]*\})?\??/g, NOBODY)
    .replace(/\*/g, NOBODY);
  const res = await app.request(`http://localhost${path}`, {
    method: route.method,
    headers,
    body: ["GET", "HEAD", "OPTIONS"].includes(route.method) ? undefined : "{}",
  });
  const answer = (await res
    .clone()
    .json()
    .catch(() => ({}))) as { code?: string };
  return { status: res.status, code: answer?.code };
}

/** Every row this business owns, table by table, as one fingerprint each. */
async function everyRow(): Promise<Record<string, string>> {
  const tables = (await db.execute(sql`
    select table_schema as s, table_name as t
    from information_schema.columns c
    join information_schema.tables using (table_schema, table_name)
    where c.column_name = 'organization_id'
      and table_type = 'BASE TABLE'
      and table_schema not in ('pg_catalog', 'information_schema')
    order by 1, 2
  `)) as unknown as { s: string; t: string }[];
  const prints: Record<string, string> = {};
  for (const { s, t } of tables) {
    // The switch itself is a row, and the test is what moves it.
    if (t === "module_state") continue;
    const [row] = (await db.execute(
      sql`select count(*)::text || ':' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') as print
          from ${sql.identifier(s)}.${sql.identifier(t)} x
          where x.organization_id = ${orgId}`,
    )) as unknown as { print: string }[];
    prints[`${s}.${t}`] = row?.print ?? "";
  }
  return prints;
}

beforeAll(async () => {
  const list = join(
    import.meta.dir,
    "../../../packages/modules-test/public-routes.ts",
  );
  ({ PUBLIC_BY_DESIGN } = (await import(list)) as {
    PUBLIC_BY_DESIGN: Set<string>;
  });
  // An empty list would have every public page asked as if it were a screen.
  expect(PUBLIC_BY_DESIGN.size).toBeGreaterThan(20);
  const found = await discoverOptionalModules();
  // The platform's own modules beside them, as on a real host: the optional
  // ones depend on them, and theirs are the routes that must stay open.
  const { loaded } = loadModules(app, [crm, money, ...found]);
  optional = found.filter((m) => m.optional && loaded.includes(m.id));
  // Registered last, as the host's own routes are: behind every module's.
  app.get("/api/after-the-modules", requireSession(), (c) =>
    c.json({ ok: true }),
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Module off ${suffix}`, slug: `module-off-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterAll(async () => {
  if (orgId) await dropOrganization(orgId);
  await dropUsers(email);
});

test("there are optional modules to ask, and each has routes", () => {
  // A sweep over nothing passes everything below it.
  expect(optional.map((m) => m.id)).toEqual(
    expect.arrayContaining([
      "shop",
      "pos",
      "scheduling",
      "subscriptions",
      "pro-projects",
    ]),
  );
  for (const module of optional) {
    expect(routesOf(module).length, module.id).toBeGreaterThan(0);
  }
});

test("a module that is off refuses every signed-in route, and one that is on is reached", async () => {
  const open: string[] = [];
  const shut: string[] = [];
  const changed: string[] = [];

  for (const module of optional) {
    const routes = routesOf(module);

    // Nobody has been asked yet: a fresh instance.
    for (const route of routes) {
      const got = await ask(route);
      if (got.status !== 404 || got.code !== "MODULE_OFF") {
        open.push(
          `${module.id} never turned on: ${route.method} ${route.path} answered ${got.status}`,
        );
      }
    }

    // Turned off on purpose, and nothing moves.
    await setModuleEnabled(orgId, module.id, false);
    const before = await everyRow();
    for (const route of routes) {
      const got = await ask(route);
      if (got.status !== 404 || got.code !== "MODULE_OFF") {
        open.push(
          `${module.id} turned off: ${route.method} ${route.path} answered ${got.status}`,
        );
      }
    }
    const after = await everyRow();
    for (const table of Object.keys(after)) {
      if (after[table] !== before[table]) {
        changed.push(`${module.id} turned off: ${table} changed`);
      }
    }

    // Turned on, and the same requests arrive.
    await setModuleEnabled(orgId, module.id, true);
    for (const route of routes) {
      const got = await ask(route);
      if (got.code === "MODULE_OFF") {
        shut.push(
          `${module.id} turned on: ${route.method} ${route.path} still refused as off`,
        );
      }
    }
    // Off again, so a module that hosts another is asked with its plugin's
    // routes shut too rather than with whatever the last pass left.
    await setModuleEnabled(orgId, module.id, false);
  }

  expect(open).toEqual([]);
  expect(changed).toEqual([]);
  expect(shut).toEqual([]);
}, 600_000);

test("a module stays open while one built on it is on", async () => {
  // The till rings up the shop's products. With the shop off and the till on,
  // the catalogue the till reads has to answer.
  const products = () =>
    app.request("http://localhost/api/shop/products", { headers });
  await setModuleEnabled(orgId, "shop", false);
  await setModuleEnabled(orgId, "pos", false);
  expect((await products()).status).toBe(404);

  await setModuleEnabled(orgId, "pos", true);
  expect((await products()).status).toBe(200);

  // And not the other way round: the shop does not open the till.
  await setModuleEnabled(orgId, "pos", false);
  await setModuleEnabled(orgId, "shop", true);
  const tills = await app.request("http://localhost/api/pos/settings", {
    headers,
  });
  expect(tills.status).toBe(404);
  await setModuleEnabled(orgId, "shop", false);
});

test("a request a module passes on does not carry the switch with it", async () => {
  // A published page answers at `/:base/*` and passes on whatever is not its
  // own, which is every path the host registers after the modules. With that
  // module off, the host's route still has to answer.
  const res = await app.request("http://localhost/api/after-the-modules", {
    headers,
  });
  expect(res.status).toBe(200);
});

test("the platform's own routes are not behind the switch", async () => {
  const res = await app.request("http://localhost/api/contacts", { headers });
  expect(res.status).toBe(200);
});

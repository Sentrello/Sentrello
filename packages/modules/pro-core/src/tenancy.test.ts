import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import proCore from "./index";

/**
 * No `pro-*` package hands one business another business's rows.
 *
 * **Core has had this property since 2026-09-04 and Modules since; these
 * packages had none.** Three packages holding a business's shortened links and
 * every click on them, its jobs, budgets and logged hours, and much of its CRM
 * and books — and nothing anywhere asked whether one business could read
 * another's.
 *
 * The invariant a test database cannot check by accident: with one business in
 * it, a scoped query and an unscoped one return exactly the same thing. So
 * there are two businesses here, the marker lives only in the second, and the
 * sweep asks the first for everything.
 *
 * **What it can see, said plainly.** It visits every GET route these packages
 * register and can only detect a leak where the second business has a row
 * carrying the marker — so the seed list matters more than the package list. A
 * package with no seed still has its reads swept and contributes nothing to
 * catch them with. In Modules that exact gap let a deleted `organizationId`
 * filter pass unnoticed.
 *
 * **A leak that is a number needs no separate marker here, and that is a
 * property of the code rather than an omission.** Core's sweep grew one on
 * 2026-09-09, because a ledger report reads the whole ledger and a total
 * counting both businesses carries nobody's name. These packages are shaped
 * differently: every money figure — a job's budget, its logged hours, its
 * costs and margin — is reached through a *project id*, and `jobMoneyMany` is
 * handed the ids of the projects already selected for this business. A figure
 * therefore cannot cross without its project crossing first, and the project
 * carries a name.
 *
 * It was tried: seeding the second business a cost for a distinctive sum and
 * searching for it caught nothing, because the cost query is filtered by
 * project id as well as by organization. An assertion that cannot be shown to
 * catch its own bug is worth less than nothing, so it was taken out rather
 * than left in looking like coverage.
 *
 * **What that leaves uncovered**: an endpoint that sums money across the whole
 * business without going through a project. None exists today. One added later
 * wants the amount marker Core's sweep already has.
 */
/*
 * The siblings are loaded at run time, not imported.
 *
 * A static `../../pro-projects/src/index` pulls that package into this one's
 * TypeScript program, and the build emits twenty-three `.d.ts` files into
 * *its* source tree — build output in somebody else's package, which lint then
 * fails on. Pro has no linked `@sentrello/*` at its root the way Modules does,
 * so there is no third path today; when there is, this becomes an import.
 */
type Loaded = Parameters<typeof registerForTest>[0];
const sibling = async (name: string): Promise<Loaded> =>
  (
    (await import(`${import.meta.dir}/../../${name}/src/index.ts`)) as {
      default: Loaded;
    }
  ).default;

let PACKAGES: Record<string, Loaded>;

const suffix = crypto.randomUUID().slice(0, 8);
/** In the second business's rows, and in none of the first's. */
const MARKER = `zzpro${suffix}`;

/**
 * Created through each package's own route, not inserted.
 *
 * A hand-made row may not satisfy what a list expects and so never appears in
 * any response, which makes a test that cannot fail. Both of these were
 * checked by removing a filter and watching the marker cross.
 */
const SEEDS: [string, string, Record<string, unknown>][] = [
  ["projects", "/api/projects", { name: MARKER, key: "ZZP" }],
  ["accounting", "/api/dimensions", { kind: "class", name: MARKER }],
];

let aHeaders: Headers;
let bHeaders: Headers;
let aOrgId: string;
let bOrgId: string;

async function business(label: string) {
  const signUp = await signUpAsOwner({
    email: `protenancy-${label}-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: label,
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `${label} ${suffix}`, slug: `${label}-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
  return { headers, orgId: org.id };
}

beforeAll(async () => {
  for (const [dir, table] of [
    // The exact ledger names each package's own tests use. A different name is
    // an empty ledger, which makes the migrator try to create tables that are
    // already there.
    ["pro-projects", "__drizzle_migrations_pro_projects"],
  ] as const) {
    await runModuleMigrations(`${import.meta.dir}/../../${dir}/drizzle`, table);
  }

  PACKAGES = {
    "pro-core": proCore as unknown as Loaded,
    projects: await sibling("pro-projects"),
    accounting: await sibling("pro-accounting"),
  };

  const a = await business("alpha");
  aHeaders = a.headers;
  aOrgId = a.orgId;

  const b = await business("beta");
  bHeaders = b.headers;
  bOrgId = b.orgId;

  for (const [pkg, path, body] of SEEDS) {
    const app = registerForTest(PACKAGES[pkg] as Loaded);
    const res = await app.request(`http://localhost${path}`, {
      method: "POST",
      headers: b.headers,
      body: JSON.stringify(body),
    });
    // Loudly. A seed that silently failed is how a sweep passes while proving
    // nothing at all.
    if (res.status >= 400) {
      throw new Error(`seeding ${path} answered ${res.status}`);
    }
  }

  /*
   * And a bank rule in the second business, through pro-accounting's own
   * route. It needs an account to categorise into, so it cannot ride in the
   * static list above — the account row is planted directly, the rule goes
   * in the front door like every other seed.
   */
  const [bAccount] = await db
    .insert(schema.accounts)
    .values({
      organizationId: bOrgId,
      code: "6100",
      name: MARKER,
      type: "expense",
    })
    .returning();
  if (!bAccount) throw new Error("seeding an account wrote no row");
  const rule = await registerForTest(PACKAGES.accounting as Loaded).request(
    "http://localhost/api/bank-rules",
    {
      method: "POST",
      headers: bHeaders,
      body: JSON.stringify({
        name: MARKER,
        matchText: MARKER,
        accountId: bAccount.id,
      }),
    },
  );
  if (rule.status >= 400) {
    throw new Error(`seeding a bank rule answered ${rule.status}`);
  }
}, 120_000);

afterAll(async () => {
  for (const orgId of [aOrgId, bOrgId]) {
    /*
     * The other packages' tables, named rather than imported. The seeds are
     * made through their routes and a static import of their schema would
     * pull the package into this one's bundle — the same reason the seeding
     * side of this file loads them dynamically.
     */
    for (const table of [
      "projects.task_activity",
      "projects.task_watchers",
      "projects.task_relations",
      "projects.tasks",
      "projects.task_statuses",
      "projects.projects",
    ]) {
      await db.execute(
        sql`delete from ${sql.raw(table)} where organization_id = ${orgId}`,
      );
    }
    await db
      .delete(schema.bankRules)
      .where(eq(schema.bankRules.organizationId, orgId));
    await db
      .delete(schema.dimensions)
      .where(eq(schema.dimensions.organizationId, orgId));
    await db
      .delete(schema.securityEvents)
      .where(eq(schema.securityEvents.organizationId, orgId));
    await db
      .delete(schema.accounts)
      .where(eq(schema.accounts.organizationId, orgId));
    await db
      .delete(schema.member)
      .where(eq(schema.member.organizationId, orgId));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, orgId));
  }
});

test("the business that owns the rows can see them", async () => {
  /*
   * The other half of the sweep, and the half without which it proves
   * nothing: a seed that never landed leaks nothing either, so an empty
   * `leaked` would look identical to a product with no tenancy bugs.
   */
  const seen: string[] = [];
  for (const [name, path] of [
    ["projects", "/api/projects"],
    ["accounting", "/api/bank-rules"],
    ["accounting", "/api/dimensions"],
  ] as const) {
    const app = registerForTest(PACKAGES[name] as Loaded);
    const res = await app.request(`http://localhost${path}`, {
      headers: bHeaders,
    });
    if ((await res.text()).includes(MARKER)) seen.push(name);
  }
  expect(seen).toEqual(["projects", "accounting", "accounting"]);
}, 60_000);

test("no read returns another business's marked rows", async () => {
  const leaked: string[] = [];
  let checked = 0;

  for (const [name, mod] of Object.entries(PACKAGES)) {
    const app = registerForTest(mod) as unknown as {
      routes?: { method: string; path: string }[];
      request: (url: string, init?: RequestInit) => Promise<Response>;
    };

    const seen = new Set<string>();
    for (const route of app.routes ?? []) {
      // Reads only: this asks what a caller can *see*, and a POST with a
      // fictional body would mostly be answering a validation error.
      if (route.method !== "GET" || !route.path.startsWith("/api")) continue;
      if (seen.has(route.path)) continue;
      seen.add(route.path);
      checked += 1;

      const path = route.path
        .replace(/:[A-Za-z]+\{[^}]*\}/g, "nothing")
        .replace(/:[A-Za-z]+/g, "nothing")
        .replace(/\*/g, "nothing");
      const res = await app.request(`http://localhost${path}`, {
        headers: aHeaders,
      });
      if ((await res.text()).includes(MARKER)) {
        leaked.push(`${name}: GET ${route.path} -> ${res.status}`);
      }
    }
  }

  // A sweep that swept nothing passes every assertion after it.
  expect(checked).toBeGreaterThan(20);
  // Named rather than counted, so a regression says which door opened.
  expect(leaked).toEqual([]);
}, 180_000);

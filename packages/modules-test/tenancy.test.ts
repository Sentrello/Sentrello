import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import { docSites } from "../modules/mod-docs/src/schema";
import { shopOrders } from "../modules/mod-shop/src/schema-sales";
import { MODULES as SWEPT } from "./modules";

/**
 * No module hands one business another business's rows.
 *
 * Core has the same property and it is the one that matters most, because a
 * test database cannot check it by accident: with one business in it, a scoped
 * query and an unscoped one return exactly the same thing. Sampling in Core
 * found thirty-four of forty-six org filters could be deleted with the whole
 * suite still green.
 *
 * **The seed goes through each module's own create route, never an INSERT.**
 * Core's first attempt at this seeded rows directly and could not be made to
 * fail even with a filter removed, because the row did not satisfy what the
 * list expected and never appeared in any response. A test that cannot be
 * shown to catch its own bug is worth less than nothing.
 *
 * **What this does not cover**, said plainly: a leak that is a number. A
 * dashboard total quietly counting both businesses has no marker in it and
 * would pass here. Those want assertions where the figures are computed.
 */

/*
 * Every module. SEO was not here until 2026-09-09, and a whole module absent
 * from the sweep is a whole module whose reads were checked by nothing — this
 * one holds a business's sites, keywords, rankings, and which contact each
 * project is for.
 */
const MODULES = SWEPT;

const suffix = crypto.randomUUID().slice(0, 8);
/** In the second business's rows, and in none of the first's. */
const MARKER = `zzten${suffix}`;
/**
 * The other kind of marker: a sum no real figure would land on.
 *
 * A shop dashboard totals every order this business has taken, scoped by
 * organization and nothing else — so a figure counting both businesses carries
 * nobody's name and a sweep searching only for names walks past it.
 * £8,675,309.11 is large enough that nothing seeded reaches it and odd enough
 * that a rounded total cannot arrive at it by chance.
 */
const AMOUNT = 867_530_911;

/** One create per module, chosen because the thing it makes is what that
 *  module's own screens list. A module with nothing here still has every read
 *  swept — it just contributes no marker of its own. */
const SEEDS: [keyof typeof MODULES, string, Record<string, unknown>][] = [
  ["shop", "/api/shop/categories", { name: MARKER }],
  ["shop", "/api/shop/products", { name: MARKER, priceCents: 2500 }],
  [
    "scheduling",
    "/api/scheduling/services",
    { name: MARKER, durationMinutes: 60, priceCents: 12_500 },
  ],
  ["newsletter", "/api/newsletter/lists", { name: MARKER }],
  ["documents", "/api/documents/folders", { name: MARKER }],
  /*
   * Without a marker of its own, every SEO read could return another
   * business's projects and this would still pass: a module being enumerated
   * is not the same as a module being checked.
   */
  ["seo", "/api/seo/projects", { name: MARKER, domain: `${MARKER}.example` }],
  // Carried over from Pro's own sweep when short links became a module. The
  // marker goes in the destination, which is what every links read returns.
  ["links", "/api/links", { url: `https://${MARKER}.example/page` }],
  /*
   * The POS and Subscriptions were enumerated by none of these sweeps until
   * 2026-09-12 — two modules people pay for, never asked whether they answer
   * somebody else's business. Enumeration alone is not enough, for the reason
   * written above SEO: without a marker of its own a module could return
   * another business's rows and this would still pass.
   */
  ["pos", "/api/pos/modifier-groups", { name: MARKER }],
  [
    "subscriptions",
    "/api/subscriptions/plans",
    { name: MARKER, unitPriceCents: 2500, billingInterval: "monthly" },
  ],
];

let aHeaders: Headers;
let bHeaders: Headers;
let aOrgId: string;
let bOrgId: string;
let aUserId: string;
let bUserId: string;

async function business(label: string) {
  const signUp = await signUpAsOwner({
    email: `tenancy-${label}-${suffix}@example.test`,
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
  return { headers, orgId: org.id, userId: signUp.response.user.id };
}

beforeAll(async () => {
  for (const [dir, table] of [
    ["mod-shop", "__drizzle_migrations_mod_shop"],
    // The exact ledger names each module's own tests use. A different name is
    // an empty ledger, which makes the migrator try to create tables that are
    // already there.
    ["mod-scheduling", "__drizzle_migrations_scheduling"],
    ["mod-newsletter", "__drizzle_migrations_newsletter"],
    ["mod-documents", "__drizzle_migrations_documents"],
    ["mod-docs", "__drizzle_migrations_docs"],
    ["mod-seo", "__drizzle_migrations_mod_seo"],
    // The ledger keeps its old name: it is a table on instances that already
    // ran these migrations, and renaming it would present an empty ledger to
    // the migrator, which would then try to create tables already there.
    ["mod-links", "__drizzle_migrations_pro_links"],
    ["mod-pos", "__drizzle_migrations_mod_pos"],
  ] as const) {
    await runModuleMigrations(
      `${import.meta.dir}/../modules/${dir}/drizzle`,
      table,
    );
  }

  const a = await business("alpha");
  aHeaders = a.headers;
  aOrgId = a.orgId;
  aUserId = a.userId;

  const b = await business("beta");
  bHeaders = b.headers;
  bOrgId = b.orgId;
  bUserId = b.userId;

  /*
   * Docs is seeded directly, because it has no create route to seed through:
   * a documentation site arrives when a repository is published, which is a
   * sync rather than a form. Its own tests insert the row the same way.
   *
   * The rule about creating through the module's own route exists because a
   * hand-made row may not satisfy what a list expects, and so never appears in
   * any response — a test that cannot fail. Checked rather than assumed here:
   * removing the site query's `organizationId` filter makes this fail.
   */
  await db
    .insert(docSites)
    .values({ organizationId: bOrgId, title: MARKER, basePath: "/docs" });

  /*
   * An order for the second business, worth a sum nothing else would produce.
   *
   * Inserted rather than checked out through the storefront, and that is safe
   * here for the reason the rule exists: the concern is a hand-made row not
   * satisfying what a list expects and so never appearing. A dashboard total
   * is a `sum()` over a column — it reads this row exactly as it reads a real
   * one. Proved by unscoping the query and watching the figure cross.
   */
  await db.insert(shopOrders).values({
    organizationId: bOrgId,
    number: `ZZ-${suffix}`,
    token: `zzorder${suffix}`,
    // Paid, because the dashboard counts what was actually sold — a pending
    // order is excluded by status and would make this seed inert.
    status: "paid",
    currency: "GBP",
    subtotalCents: AMOUNT,
    totalCents: AMOUNT,
  });

  for (const [module, path, body] of SEEDS) {
    const app = registerForTest(MODULES[module]);
    const res = await app.request(`http://localhost${path}`, {
      method: "POST",
      headers: bHeaders,
      body: JSON.stringify(body),
    });
    // Loudly. A seed that silently failed is how a sweep passes while proving
    // nothing at all.
    if (res.status >= 400) {
      throw new Error(`seeding ${path} answered ${res.status}`);
    }
  }
});

afterAll(async () => {
  /*
   * The seeded site goes, and this is not tidiness.
   *
   * `doc_sites` accumulated a row per run, and the leak this seed exists to
   * catch is found by an *unfiltered* query returning the first row it sees —
   * which, with seven runs' rows in the table, was somebody else's stale
   * marker rather than this run's. The sweep passed over a real leak because
   * of rows a previous run left behind.
   */
  await db
    .delete(docSites)
    .where(inArray(docSites.organizationId, [aOrgId, bOrgId]));
  await db
    .delete(shopOrders)
    .where(inArray(shopOrders.organizationId, [aOrgId, bOrgId]));

  for (const orgId of [aOrgId, bOrgId]) {
    await db
      .delete(schema.member)
      .where(eq(schema.member.organizationId, orgId));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, orgId));
  }
  await db
    .delete(schema.session)
    .where(inArray(schema.session.userId, [aUserId, bUserId]));
  await db
    .delete(schema.account)
    .where(inArray(schema.account.userId, [aUserId, bUserId]));
  await db
    .delete(schema.user)
    .where(inArray(schema.user.id, [aUserId, bUserId]));
});

test("the business that owns the rows can see them", async () => {
  // The other half of the pair, and the one that keeps the sweep honest: if
  // the seed stopped working, everything below would pass by returning nothing
  // at all.
  const app = registerForTest(MODULES.shop);
  const mine = await app.request("http://localhost/api/shop/products", {
    headers: bHeaders,
  });
  expect(await mine.text()).toContain(MARKER);
});

test("no read in any module returns another business's rows", async () => {
  const leaked: string[] = [];
  let checked = 0;

  for (const [name, mod] of Object.entries(MODULES)) {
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
      const body = await res.text();
      if (body.includes(MARKER)) {
        leaked.push(`${name}: GET ${route.path} -> ${res.status}`);
      } else if (body.includes(String(AMOUNT))) {
        // The figure rather than the name: a total counting both businesses
        // has nobody's name in it.
        leaked.push(
          `${name}: GET ${route.path} -> ${res.status} (the other business's money)`,
        );
      }
    }
  }

  expect(checked).toBeGreaterThan(50);
  // Named rather than counted, so a regression says which door opened.
  expect(leaked).toEqual([]);
}, 180_000);

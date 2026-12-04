import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import docs from "./index";
import { docPages, docSites, docVersions } from "./schema";
import { syncDueSites } from "./sync";

/**
 * A site is served where it says it is.
 *
 * `basePath` is a column, a field on the settings route and the thing every
 * link on every page is built from — and the public routes were registered at
 * the literal string `/docs`. Their own comment says the pattern "matches
 * everything under the base path", which is what the author believed and is
 * only true of the default.
 *
 * So a business that moved its site to `/handbook` got a site whose every
 * internal link, whose search box and whose sitemap pointed at `/handbook/…`,
 * and whose instance answered none of it — the application's own shell did,
 * because the path fell through to it. The pages were still at `/docs/…`,
 * reachable only by somebody who guessed. The setting was stored, validated,
 * and refused where it would shadow a screen; the half nobody wrote was
 * serving it.
 *
 * `/docs` keeps working, because that is where readers expect a site and where
 * every existing one already is.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(docs);

let orgId: string;
let headers: Headers;
let siteId: string;

const visit = (path: string) => app.request(`http://localhost${path}`);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_docs",
  );

  const signUp = await signUpAsOwner({
    email: `docsbase-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Docs base ${suffix}`, slug: `docsbase-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [site] = await db
    .insert(docSites)
    .values({
      organizationId: orgId,
      title: "Handbook",
      basePath: "/docs",
      indexable: true,
    })
    .returning();
  if (!site) throw new Error("no site");
  siteId = site.id;

  const [version] = await db
    .insert(docVersions)
    .values({
      organizationId: orgId,
      siteId: site.id,
      label: "Current",
      slug: "",
      isDefault: true,
      isCurrent: true,
    })
    .returning();
  if (!version) throw new Error("no version");

  await db.insert(docPages).values({
    organizationId: orgId,
    siteId: site.id,
    versionId: version.id,
    title: "Installing it",
    slug: "install",
    body: "Put it on a machine.",
    position: 0,
  });
});

afterAll(async () => {
  for (const t of [docPages, docVersions, docSites]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

/**
 * Moved the way a business moves it — through the settings route.
 *
 * Not a direct write. The public routes remember whether anything has moved off
 * `/docs`, because the pair that finds a moved site is reached by every request
 * no earlier route matched; the route is what forgets that. Writing the row
 * behind its back would leave these tests passing because of whatever the memo
 * happened to hold, which is no test at all.
 */
const moveTo = async (basePath: string) => {
  const res = await app.request("http://localhost/api/docs/site", {
    method: "PUT",
    headers,
    body: JSON.stringify({ basePath }),
  });
  expect(res.ok, `could not move the site to ${basePath}`).toBe(true);
};

/**
 * First in this file, and it has to be.
 *
 * The memo in front of the moved-site routes exists so an ordinary page load does
 * not pay for two queries to learn that nothing has moved, and it is forgotten
 * where a base path is written. Nothing else ever clears it — so once another
 * test in this file has moved a site, the memo reads "something has moved" for
 * the rest of the run and this test passes whether the forgetting happens or not.
 * It was written further down, it could not fail, and moving it up is the whole
 * of the fix.
 *
 * A time-based memo would have been shorter and wrong for a few seconds, which is
 * long enough for whoever pressed Save to watch the old address keep working and
 * conclude the setting does nothing.
 */
test("a site moved a moment ago is served a moment later", async () => {
  // Somewhere the memo has certainly been asked and answered "nothing has
  // moved", so a stale answer would be the one in hand.
  expect((await visit("/not-a-site-at-all")).status).not.toBe(200);

  await moveTo("/manual");
  try {
    const page = await visit("/manual/install");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Installing it");
  } finally {
    await moveTo("/docs");
  }

  // And back again, with no wait: the old address answers and the new one does
  // not.
  expect((await visit("/manual/install")).status).not.toBe(200);
  expect((await visit("/docs/install")).status).toBe(200);
});

test("the default is served at /docs, as it always was", async () => {
  const page = await visit("/docs/install");
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Installing it");
  // The bare base path redirects to the version's first page, which is the
  // behaviour it has always had.
  expect([200, 302]).toContain((await visit("/docs")).status);
});

test("a site moved to its own path is served there", async () => {
  await moveTo("/handbook");
  try {
    const page = await visit("/handbook/install");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Installing it");
    // And every link it draws agrees with where it was found.
    expect(html).not.toContain('href="/docs/');

    expect([200, 302]).toContain((await visit("/handbook")).status);
  } finally {
    await moveTo("/docs");
  }
});

test("search and the sitemap move with it", async () => {
  await moveTo("/handbook");
  try {
    const found = await visit("/handbook/_search?q=install");
    expect(found.status).toBe(200);
    expect(JSON.stringify(await found.json())).toContain("install");

    const map = await visit("/handbook/sitemap.xml");
    expect(map.status).toBe(200);
    const xml = await map.text();
    expect(xml).toContain("/handbook/install");
  } finally {
    await moveTo("/docs");
  }
});

/*
 * And nothing else is claimed.
 *
 * These routes have to match a single unknown segment to find a site that moved,
 * which is the broadest shape of route in the product. It declines anything that
 * is not the site's own path, so the application's screens, the other modules'
 * public pages and the shell behind them all still answer.
 */
test("a path that is not the site's is left to whatever is behind it", async () => {
  await moveTo("/handbook");
  try {
    expect((await visit("/somewhere-else")).status).not.toBe(200);
    expect((await visit("/somewhere-else/deeper")).status).not.toBe(200);
    // The old address stops being the site when the site moves off it.
    const old = await visit("/docs/install");
    expect(old.status).not.toBe(200);
  } finally {
    await moveTo("/docs");
  }
});

/**
 * And the one base path that must never be accepted.
 *
 * The root takes everything. While the setting was stored and never served that
 * was merely strange; now it would hand the whole instance — every screen, every
 * other module's public page — to the documentation site. A business that wants
 * its docs at the root of an address has a hostname for that, which this module
 * already honours. The prefixes the other modules publish under are refused for
 * the same reason, which is why the list beside `/docs` grew.
 */
test("the root, and another module's doorway, are refused", async () => {
  const put = (basePath: string) =>
    app.request("http://localhost/api/docs/site", {
      method: "PUT",
      headers,
      body: JSON.stringify({ basePath }),
    });
  const current = async () => {
    const [row] = await db
      .select({ basePath: docSites.basePath })
      .from(docSites)
      .where(eq(docSites.id, siteId));
    return row?.basePath;
  };

  for (const asked of ["/", "//", "/shop", "/newsletter", "/api", "/book"]) {
    await put(asked);
    expect(await current(), `${asked} was accepted`).toBe("/docs");
  }

  // Guarding the loop above: something that is not reserved still works, or
  // this test would pass against a setting nobody can change at all.
  await put("/handbook");
  expect(await current()).toBe("/handbook");
  await put("/docs");
  expect(await current()).toBe("/docs");
});

/**
 * And a page says where it lives, in the same words the sitemap uses.
 *
 * The theme has rendered a canonical link and an `og:url` from `view.canonical`
 * since it was written, and every caller passed `null` — so no published page
 * ever carried either. Built, correct, and reached by nothing, which is this
 * project's most reliable bug class.
 *
 * It matters more here than on most sites. A page answers at two addresses, with
 * and without the base path, and `robots.txt` disallows one of them: without a
 * canonical a search engine picks whichever it found first and may pick the one
 * it is not allowed to fetch. Asserted against the sitemap's own entry in the
 * same breath, because the two are one claim about one page.
 */
test("a page's canonical is the address its sitemap entry gives", async () => {
  const page = await visit("/docs/install");
  expect(page.status).toBe(200);
  const html = await page.text();

  const map = await visit("/docs/sitemap.xml");
  const xml = await map.text();
  const inMap = /<loc>([^<]*\/docs\/install)<\/loc>/.exec(xml)?.[1];
  expect(inMap, "the sitemap should name the page").toBeTruthy();

  expect(html).toContain(`<link rel="canonical" href="${inMap}">`);
  expect(html).toContain(`<meta property="og:url" content="${inMap}">`);
});

/*
 * Put away, and still read every hour.
 *
 * The hourly sync gated on the instance's licence alone, so a business that
 * put Docs away under Modules kept having its repository fetched with the
 * token it had handed over.
 */
test("a site whose business put Docs away is not synced", async () => {
  const repository = `acme-${suffix}/away`;
  await db
    .update(docSites)
    .set({ autoSync: true, repository })
    .where(eq(docSites.id, siteId));
  await db
    .insert(schema.moduleState)
    .values({ organizationId: orgId, moduleId: "docs", enabled: false })
    .onConflictDoUpdate({
      target: [schema.moduleState.organizationId, schema.moduleState.moduleId],
      set: { enabled: false },
    });
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes(repository)) asked.push(url);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    await syncDueSites();
    expect(asked, "a put-away site was still fetched").toEqual([]);
  } finally {
    globalThis.fetch = realFetch;
    await db
      .update(docSites)
      .set({ autoSync: false, repository: null })
      .where(eq(docSites.id, siteId));
    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
  }
});

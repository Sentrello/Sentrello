import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import docs from "./index";
import { docLocales, docPages, docSites, docVersions } from "./schema";
import { sourcesFor } from "./sync";

/**
 * Versions, languages and how the site looks.
 *
 * All of it was database-only: a customer who bought this could publish their
 * repository and then had no way to name the site, choose its colour, add a
 * second version or a second language. These are the rules that stop the
 * screens producing a site nobody can read.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `docsmanage-${suffix}@x.test`;
const app = registerForTest(docs);

let headers: Headers;
let orgId: string;
let siteId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });

beforeAll(async () => {
  // The module's own tables. Every module's tests do this: the test database
  // has whatever the last run left, not whatever this module expects.
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_docs",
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
    body: { name: `Docs ${suffix}`, slug: `docsmanage-${suffix}` },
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
    .values({ organizationId: orgId, title: "Handbook", basePath: "/docs" })
    .returning();
  if (!site) throw new Error("no site");
  siteId = site.id;

  await db.insert(docVersions).values({
    organizationId: orgId,
    siteId,
    label: "Current",
    slug: "",
    isDefault: true,
    isCurrent: true,
  });
  await db.insert(docLocales).values({
    organizationId: orgId,
    siteId,
    code: "en",
    label: "English",
    isDefault: true,
  });
});

afterAll(async () => {
  // What loading the module published, so the next suite in this process
  // starts with a robots.txt that advertises nothing.
  const { clearCrawlable } = await import("@sentrello/module-sdk");
  clearCrawlable();
  for (const t of [docPages, docLocales, docVersions, docSites]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("the site can be named and coloured from a screen", async () => {
  const res = await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({
      title: "Acme Handbook",
      primaryColor: "#8b1e3f",
      indexable: false,
    }),
  });
  expect(res.status).toBe(200);

  const [site] = await db
    .select()
    .from(docSites)
    .where(eq(docSites.id, siteId));
  expect(site?.title).toBe("Acme Handbook");
  expect(site?.primaryColor).toBe("#8b1e3f");
  expect(site?.indexable).toBe(false);
});

test("a font family is stored, and a hostile one is not", async () => {
  const good = await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({ fontFamily: "Georgia, serif" }),
  });
  expect(good.status).toBe(200);
  expect(
    (await db.select().from(docSites).where(eq(docSites.id, siteId)))[0]
      ?.fontFamily,
  ).toBe("Georgia, serif");

  // Free text going into a stylesheet: a semicolon or a brace ends the rule
  // it landed in and starts writing a new one.
  const before = (
    await db.select().from(docSites).where(eq(docSites.id, siteId))
  )[0]?.fontFamily;
  const hostile = await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({
      fontFamily: "Arial; } .evil { color: red } /*",
    }),
  });
  // Refused by name, not kept quietly behind a 200.
  expect(hostile.status).toBe(400);
  expect(
    (await db.select().from(docSites).where(eq(docSites.id, siteId)))[0]
      ?.fontFamily,
  ).toBe(before);

  const cleared = await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({ fontFamily: null }),
  });
  expect(cleared.status).toBe(200);
  expect(
    (await db.select().from(docSites).where(eq(docSites.id, siteId)))[0]
      ?.fontFamily,
  ).toBeNull();
});

test("a hostname pasted as a URL still matches a request", async () => {
  // Somebody pastes what is in their address bar. Stored as typed, the site
  // would match no Host header at all and simply never appear.
  await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({ hostname: "HTTPS://Docs.Example.com/handbook" }),
  });
  const [site] = await db
    .select()
    .from(docSites)
    .where(eq(docSites.id, siteId));
  expect(site?.hostname).toBe("docs.example.com");
});

test("nonsense does not overwrite what was there", async () => {
  const before = await db
    .select()
    .from(docSites)
    .where(eq(docSites.id, siteId));
  await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({
      title: "   ",
      primaryColor: "puce",
      footerStyle: "sideways",
    }),
  });
  const [after] = await db
    .select()
    .from(docSites)
    .where(eq(docSites.id, siteId));
  expect(after?.title).toBe(before[0]?.title);
  expect(after?.primaryColor).toBe(before[0]?.primaryColor);
  expect(after?.footerStyle).toBe(before[0]?.footerStyle);
});

test("a second version can be added, and cannot steal the first one's address", async () => {
  const made = await req("/api/docs/versions", {
    method: "POST",
    body: JSON.stringify({ label: "1.0", slug: "1.0", banner: "unmaintained" }),
  });
  expect(made.status).toBe(201);

  // The empty slug is the version served at the root. Two of those would make
  // two versions answer the same URL.
  const clash = await req("/api/docs/versions", {
    method: "POST",
    body: JSON.stringify({ label: "Another", slug: "" }),
  });
  expect(clash.status).toBe(409);
});

test("promoting a version demotes the one that was default", async () => {
  const versions = await db
    .select()
    .from(docVersions)
    .where(eq(docVersions.siteId, siteId));
  const old = versions.find((v) => v.slug === "1.0");
  expect(old).toBeDefined();

  const res = await req(`/api/docs/versions/${old?.id}`, {
    method: "PATCH",
    body: JSON.stringify({ isDefault: true }),
  });
  expect(res.status).toBe(200);

  const after = await db
    .select()
    .from(docVersions)
    .where(
      and(eq(docVersions.siteId, siteId), eq(docVersions.isDefault, true)),
    );
  // Exactly one, or the site resolves to whichever row came back first.
  expect(after).toHaveLength(1);
  expect(after[0]?.slug).toBe("1.0");
});

test("the default version cannot be deleted, and the last one cannot either", async () => {
  const versions = await db
    .select()
    .from(docVersions)
    .where(eq(docVersions.siteId, siteId));
  const current = versions.find((v) => v.isDefault);

  const refused = await req(`/api/docs/versions/${current?.id}`, {
    method: "DELETE",
  });
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain("default");

  // Put it back the way it was, then empty the site down to one version.
  const other = versions.find((v) => !v.isDefault);
  await req(`/api/docs/versions/${other?.id}`, {
    method: "PATCH",
    body: JSON.stringify({ isDefault: true }),
  });
  const goneRes = await req(`/api/docs/versions/${current?.id}`, {
    method: "DELETE",
  });
  expect(goneRes.status).toBe(200);

  const left = await db
    .select()
    .from(docVersions)
    .where(eq(docVersions.siteId, siteId));
  expect(left).toHaveLength(1);

  const lastOne = await req(`/api/docs/versions/${left[0]?.id}`, {
    method: "DELETE",
  });
  expect(lastOne.status).toBe(400);
  expect(await lastOne.text()).toContain("only version");
});

test("deleting a version takes its pages with it", async () => {
  const [extra] = await db
    .insert(docVersions)
    .values({ organizationId: orgId, siteId, label: "Old", slug: "old" })
    .returning();
  await db.insert(docPages).values({
    organizationId: orgId,
    siteId,
    versionId: extra?.id ?? "",
    slug: "gone",
    title: "Gone",
    body: "# Gone",
  });

  const res = await req(`/api/docs/versions/${extra?.id}`, {
    method: "DELETE",
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ pagesRemoved: 1 });

  // Nothing reads a page whose version is gone, so leaving it would be a row
  // that exists and cannot be reached.
  const orphans = await db
    .select()
    .from(docPages)
    .where(eq(docPages.versionId, extra?.id ?? ""));
  expect(orphans).toHaveLength(0);
});

test("a language code is checked before it is stored", async () => {
  for (const code of ["english", "e", "en_GB!", ""]) {
    const res = await req("/api/docs/locales", {
      method: "POST",
      body: JSON.stringify({ code, label: "Nope" }),
    });
    expect({ code, status: res.status }).toEqual({ code, status: 400 });
  }
  const good = await req("/api/docs/locales", {
    method: "POST",
    body: JSON.stringify({ code: "pt-BR", label: "Português" }),
  });
  expect(good.status).toBe(201);
});

test("the only language cannot be removed", async () => {
  const locales = await db
    .select()
    .from(docLocales)
    .where(eq(docLocales.siteId, siteId));
  const extra = locales.find((l) => !l.isDefault);
  await req(`/api/docs/locales/${extra?.id}`, { method: "DELETE" });

  const left = await db
    .select()
    .from(docLocales)
    .where(eq(docLocales.siteId, siteId));
  expect(left).toHaveLength(1);

  const refused = await req(`/api/docs/locales/${left[0]?.id}`, {
    method: "DELETE",
  });
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain("only language");
});

test("every appearance setting the screen offers is one the route stores", async () => {
  /*
   * The screen and the route are written in different files and shipped in
   * different artefacts, so a field can be offered and quietly dropped — which
   * is how this module came to accept 26 settings while its screen showed
   * three. A name mismatch fails silently: an unknown key is ignored, the save
   * succeeds, and the setting simply never takes.
   */
  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();
  const appearance = ui.slice(
    ui.indexOf("function Appearance()"),
    ui.indexOf('registerScreen("docs"'),
  );
  expect(appearance.length).toBeGreaterThan(1000);

  // What the screen puts into its draft, which is what gets sent.
  const offered = new Set(
    [...appearance.matchAll(/setDraft\(\{\s*\.\.\.draft,\s*([a-zA-Z]+):/g)].map(
      (m) => m[1] as string,
    ),
  );
  expect(offered.size).toBeGreaterThan(8);

  const route = await Bun.file(`${import.meta.dir}/manage.ts`).text();
  const accepted = new Set(
    [...route.matchAll(/body\.([a-zA-Z]+)/g)].map((m) => m[1] as string),
  );

  expect([...offered].filter((field) => !accepted.has(field))).toEqual([]);
});

test("the pages screen asks for the fields it puts on screen", async () => {
  /*
   * The list route returns whole rows, so a screen can read a column that the
   * sync never fills and show an empty cell for ever. These are the ones the
   * pages screen depends on; each has to exist on the table it comes from.
   */
  const schema = await Bun.file(`${import.meta.dir}/schema.ts`).text();
  const pages = schema.slice(schema.indexOf("export const docPages"));
  for (const column of [
    "sidebar_label",
    "description",
    "category_id",
    "locale",
    "tags",
    "keywords",
    "body",
  ]) {
    expect(pages).toContain(`"${column}"`);
  }
});

test("a page preview is rendered by the same code the site uses", async () => {
  // Not a second renderer. A preview built its own way is a preview that lies
  // the moment the two drift apart — the same rule the newsletter's template
  // preview follows.
  const routes = await Bun.file(`${import.meta.dir}/index.ts`).text();
  const preview = routes.slice(
    routes.indexOf('"/api/docs/preview"'),
    routes.indexOf('"/api/docs/preview"') + 900,
  );
  expect(preview).toContain("render(markdown)");
});

/** The site as it stands, and a way to change it. */
const current = async () =>
  (
    (await (await req("/api/docs/site")).json()) as {
      site: Record<string, unknown>;
    }
  ).site;

const put = (body: Record<string, unknown>) =>
  req("/api/docs/site", { method: "PUT", body: JSON.stringify(body) });

test('"edit this page" needs a template that names the page', async () => {
  const site = await current();
  // Without {path} every page's link points at the same file, which reads as
  // broken rather than as unset — so it is refused, by name, and the old
  // value stands.
  const pathless = await put({
    editUrlTemplate: "https://github.com/x/docs/edit/main",
  });
  expect(pathless.status).toBe(400);
  expect(((await pathless.json()) as { error: string }).error).toContain(
    "editUrlTemplate",
  );
  expect((await current()).editUrlTemplate).toBe(site.editUrlTemplate);

  // And http is refused: a documentation site served over TLS should not send
  // its readers somewhere that is not.
  expect(
    (await put({ editUrlTemplate: "http://example.com/edit/{path}" })).status,
  ).toBe(400);
  expect((await current()).editUrlTemplate).toBe(site.editUrlTemplate);

  await put({
    editUrlTemplate: "https://github.com/x/docs/edit/main/{path}.md",
  });
  expect((await current()).editUrlTemplate).toBe(
    "https://github.com/x/docs/edit/main/{path}.md",
  );
});

test("the base path is a path, however it is typed", async () => {
  await put({ basePath: "handbook/" });
  // Everything downstream joins this to a slug, so a missing slash or a
  // trailing one becomes a link with two slashes or none.
  expect((await current()).basePath).toBe("/handbook");

  await put({ basePath: "/docs" });
  expect((await current()).basePath).toBe("/docs");
});

/**
 * A site cannot be published onto a screen.
 *
 * The instance serves both, and it answers for the site before the
 * application — so a site at the address of a screen takes that screen away.
 * It happened with `/docs`: the Documentation screen returned a 404 on
 * refresh because the customer's own site held the path. The screen moved to
 * `/documentation`, which makes that the next path somebody would pick, so it
 * is refused along with the prefixes the instance itself owns.
 */
test("a base path that would shadow the application is refused", async () => {
  const before = await current();

  for (const basePath of [
    "/documentation",
    "/api",
    "/api/anything",
    "/assets",
    "/modules",
    "/healthz",
    // However it is typed.
    "documentation",
    "/Documentation/",
  ]) {
    // Refused by name. It used to be refused quietly — the old path kept and
    // a 200 — so the screen said saved and the site stayed where it was.
    const res = await put({ basePath });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "basePath",
    );
    const after = await current();
    expect(after.basePath, `${basePath} was accepted`).toBe(before.basePath);
  }
});

test("an ordinary base path is still taken, and tidied", async () => {
  const res = await put({ basePath: "handbook/" });
  expect(res.status).toBe(200);
  expect((await current()).basePath).toBe("/handbook");

  await put({ basePath: "/docs" });
  expect((await current()).basePath).toBe("/docs");
});

test("the sync job publishes nothing on a lapsed licence", async () => {
  // The loader never registers this bundle unlicensed; this is the second
  // layer, per run: the schedule registered at boot keeps firing after a
  // lapse, and a job that still does the work is the paid feature working
  // unattended.
  const jobs: { name: string; handler: () => Promise<unknown> }[] = [];
  let licensed = true;
  registerForTest(docs, createModuleApp(), () => licensed, {
    registerJob: (job) => jobs.push(job),
  });

  licensed = false;
  for (const name of ["sync"]) {
    const job = jobs.find((j) => j.name === name);
    expect(job).toBeDefined();
    expect(await job?.handler()).toEqual({ skipped: "not entitled" });
  }
});

test("the published site keeps serving on a lapsed licence, while writing to it stops", async () => {
  // A business's readers are not party to a billing dispute. A hostname of
  // its own makes the request unambiguous — the public route resolves a site
  // across every organization on the instance, so a test without one would
  // only prove which site happened to sort first.
  const hostname = `docs-lapsed-${suffix}.test`;
  const [version] = await db
    .select()
    .from(docVersions)
    .where(eq(docVersions.siteId, siteId));
  await db.insert(docPages).values({
    organizationId: orgId,
    siteId,
    versionId: version?.id ?? "",
    slug: "welcome",
    title: "Welcome",
    body: "# Welcome",
  });
  await db.update(docSites).set({ hostname }).where(eq(docSites.id, siteId));

  try {
    const unlicensed = registerForTest(docs, createModuleApp(), () => false);

    const published = await unlicensed.request("http://localhost/docs", {
      headers: { host: hostname },
    });
    // Redirects to the version's first page rather than the module gate's 404.
    expect(published.status).toBe(302);

    const page = await unlicensed.request("http://localhost/docs/welcome", {
      headers: { host: hostname },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Welcome");

    // The writing side is behind a session regardless of licence, so an
    // anonymous request never reaches the entitlement check at all here — the
    // point is only that it is refused, same as the public route is not.
    const write = await unlicensed.request("http://localhost/api/docs/site", {
      method: "PUT",
      headers: { host: hostname, "content-type": "application/json" },
      body: JSON.stringify({ title: "Should not land" }),
    });
    expect(write.status).not.toBe(200);
    expect(
      (
        await db
          .select({ title: docSites.title })
          .from(docSites)
          .where(eq(docSites.id, siteId))
      )[0]?.title,
    ).not.toBe("Should not land");
  } finally {
    await db
      .update(docSites)
      .set({ hostname: null })
      .where(eq(docSites.id, siteId));
    await db
      .delete(docPages)
      .where(and(eq(docPages.siteId, siteId), eq(docPages.slug, "welcome")));
  }
});

/**
 * A second version and a second language can actually be filled.
 *
 * Both shipped as far as the reader's dropdown and no further: every sync
 * wrote into the default version and the default language, so anything else
 * a business created stayed empty for ever. The settings screen even said
 * adding a language "lets the repository carry translations", and nothing in
 * the repository could reach one.
 *
 * Found 2026-09-28. The folder is what closes it, so the folder is what this
 * tests: stored where it is set, and turned into a pair the sync walks.
 */
test("a version and a language each name the folder they are filled from", async () => {
  const made = await req("/api/docs/versions", {
    method: "POST",
    body: JSON.stringify({
      label: "1.0",
      slug: "1.0",
      repositoryPath: "/docs/v1/",
      repositoryBranch: "release/1",
    }),
  });
  expect(made.status).toBe(201);
  const { version } = (await made.json()) as {
    version: { id: string; repositoryPath: string; repositoryBranch: string };
  };
  // Written with slashes round it and stored without: `/docs/v1/` and
  // `docs/v1` are the same folder, and two spellings of one folder is two
  // versions that look different and read the same.
  expect(version.repositoryPath).toBe("docs/v1");
  expect(version.repositoryBranch).toBe("release/1");

  const french = await req("/api/docs/locales", {
    method: "POST",
    body: JSON.stringify({
      code: "fr",
      label: "Français",
      repositoryPath: "fr",
    }),
  });
  expect(french.status).toBe(201);

  /*
   * And the pairs the sync walks. The default pair is always there, because a
   * site that has never touched either still syncs; the rest are the ones
   * somebody has pointed at a folder.
   */
  const pairs = await sourcesFor(siteId);
  const named = pairs.map((p) => `${p.version.label}/${p.locale?.code ?? "-"}`);
  expect(named).toContain("Current/en");
  expect(named).toContain("1.0/fr");

  // A version with no folder of its own is left out on purpose: it would read
  // the same files as the default and write them in again under another
  // label, which is a duplicate set rather than a second version.
  const empty = await req("/api/docs/versions", {
    method: "POST",
    body: JSON.stringify({ label: "3.0", slug: "3.0" }),
  });
  expect(empty.status).toBe(201);
  const after = (await sourcesFor(siteId)).map((p) => p.version.label);
  expect(after).not.toContain("3.0");

  // Tidy up, so the tests after this one see the site they set up.
  await db
    .delete(docVersions)
    .where(
      and(eq(docVersions.siteId, siteId), eq(docVersions.isDefault, false)),
    );
  await db
    .delete(docLocales)
    .where(and(eq(docLocales.siteId, siteId), eq(docLocales.isDefault, false)));
});

/**
 * A site with a hostname of its own holds that hostname.
 *
 * One instance answers on several names and the proxy in front decides what
 * each one reaches. Where a business points a domain at its documentation,
 * `robots.txt` on that domain used to advertise every other published surface
 * on the instance as well — and `/shop` on a documentation host is a 404.
 * Tolerable as an allow. Not tolerable once the Shop published a sitemap, at
 * which point the file was naming a sitemap address that does not resolve.
 * Measured on a live host on 7 October 2026 rather than reasoned about.
 */
test("a documentation host advertises the documentation and nothing else", async () => {
  const { robotsTxt, addCrawlable, removeCrawlable } = await import(
    "@sentrello/module-sdk"
  );
  const hostname = `held-${suffix}.test`;

  await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({ hostname, indexable: true }),
  });

  // Another module publishing on the same instance, which is the whole point.
  addCrawlable({
    moduleId: "shop",
    prefix: "/shop",
    sitemap: "/shop/sitemap.xml",
  });

  try {
    const held = await robotsTxt(`https://${hostname}`);
    expect(held).toContain("Allow: /docs");
    expect(held).toContain(`Sitemap: https://${hostname}/docs/sitemap.xml`);
    // The line that was untrue: a sitemap for a prefix this name does not serve.
    expect(held).not.toContain("/shop");

    /*
     * And a site with no hostname of its own claims nothing.
     *
     * This is the assertion that matters, and the first version of it could not
     * fail: it asked about an unrelated hostname, where the documentation is not
     * serving at all, so an over-broad claim was never even consulted. Here the
     * site is the catch-all — live on whatever name the reader used — which is
     * the shape every ordinary instance has, and where a claim of "this name is
     * mine" would wrongly take the shop off the file.
     */
    await db
      .update(docSites)
      .set({ hostname: null })
      .where(eq(docSites.id, siteId));
    const shared = await robotsTxt("https://somewhere-else.test");
    expect(shared).toContain("Allow: /docs");
    expect(shared).toContain("Allow: /shop");
  } finally {
    /*
     * Only the surface this test added. `clearCrawlable` would also throw away
     * what the module registered when it loaded, and the next test in this file
     * would then assert `Allow: /docs` against an instance publishing nothing —
     * which is exactly what happened when it was written that way.
     */
    removeCrawlable("shop", "/shop");
    await db
      .update(docSites)
      .set({ hostname: null })
      .where(eq(docSites.id, siteId));
  }
});

/**
 * A handbook at the instance's own address is advertised too.
 *
 * The ordinary install: somebody publishes their documentation and never points
 * a domain at it, so the site names no hostname. `robots.txt` said nothing about
 * `/docs` on any address, because the lookup behind `live` demanded an exact
 * hostname match while `siteFor` beside it accepted the catch-all. One question,
 * two readings, and the strict one was asked first — so the file whose job is to
 * invite a crawler in never mentioned the site it was published for.
 */
test("a site with no hostname of its own is advertised wherever it answers", async () => {
  const { robotsTxt } = await import("@sentrello/module-sdk");

  await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({ indexable: true }),
  });
  await db
    .update(docSites)
    .set({ hostname: null })
    .where(eq(docSites.id, siteId));

  const txt = await robotsTxt("https://whatever-they-typed.test");
  expect(txt).toContain("Allow: /docs");
  expect(txt).toContain(
    "Sitemap: https://whatever-they-typed.test/docs/sitemap.xml",
  );
});

test("a wrongly typed setting is refused, and the rest of the save does not land", async () => {
  const [before] = await db
    .select()
    .from(docSites)
    .where(eq(docSites.id, siteId));
  for (const wrong of [{ hostname: {} }, { fontFamily: [] }]) {
    const res = await req("/api/docs/site", {
      method: "PUT",
      body: JSON.stringify({ title: `Retitled ${suffix}`, ...wrong }),
    });
    expect([wrong, res.status]).toEqual([wrong, 400]);
  }
  const [after] = await db
    .select()
    .from(docSites)
    .where(eq(docSites.id, siteId));
  expect(after?.title).toBe(before?.title);
  expect(after?.hostname).toBe(before?.hostname);
  expect(after?.fontFamily).toBe(before?.fontFamily);

  const made = await req("/api/docs/versions", {
    method: "POST",
    body: JSON.stringify({ label: "Typed", slug: `typed-${suffix}` }),
  });
  expect(made.status).toBe(201);
  const { version } = (await made.json()) as { version: { id: string } };
  const res = await req(`/api/docs/versions/${version.id}`, {
    method: "PATCH",
    body: JSON.stringify({ label: "Renamed", position: "first" }),
  });
  expect(res.status).toBe(400);
  const [stored] = await db
    .select()
    .from(docVersions)
    .where(eq(docVersions.id, version.id));
  expect(stored?.label).toBe("Typed");
  expect(stored?.position).toBe(0);
});

/**
 * A save that cannot keep what it was sent says so.
 *
 * Every one of these used to be "refused quietly": the old value kept and the
 * save answering 200, so a colour typed as a word, or a menu sent as text,
 * looked saved until somebody opened the site. And nothing else in the
 * request lands with it.
 */
test("a value the site cannot use is refused by name, and nothing else lands", async () => {
  const before = await current();
  for (const [field, value] of [
    ["title", "   "],
    ["primaryColor", "puce"],
    ["navbar", "Home"],
    ["footer", { columns: 2 }],
    ["announcement", "Sale on"],
    ["basePath", "  "],
  ] as const) {
    const res = await put({ tagline: "Half saved", [field]: value });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  expect((await current()).tagline).toBe(before.tagline);
});

/**
 * An emptied box clears what its hint says it clears.
 *
 * "Left empty, the title is shown as words" — and the emptied box was read as
 * "keep the old one", so the save answered 200 and the logo came straight
 * back on the next load. Null clears too, as it always did.
 */
test("an emptied box clears the setting, as its hint says", async () => {
  const fields = {
    tagline: "Everything we know",
    logoUrl: "https://example.com/logo.svg",
    faviconUrl: "https://example.com/favicon.ico",
    fontFamily: "Georgia, serif",
    footerCopyright: "© 2026 Acme",
    editUrlTemplate: "https://github.com/x/docs/edit/main/{path}.md",
  };
  expect((await put(fields)).status).toBe(200);
  const emptied = await put(
    Object.fromEntries(Object.keys(fields).map((k) => [k, ""])),
  );
  expect(emptied.status).toBe(200);
  const after = (await current()) as unknown as Record<string, unknown>;
  for (const field of Object.keys(fields)) {
    expect([field, after[field]]).toEqual([field, null]);
  }
  // And a save that leaves them out leaves them alone.
  await put({ tagline: "Back again" });
  expect((await put({ title: "Handbook" })).status).toBe(200);
  expect((await current()).tagline).toBe("Back again");
});

/**
 * A version's address and a language's code are fixed when they are made.
 *
 * Both were taken on create and dropped on the edit with a 200, so a caller
 * renaming a version's address was told it had. The same for demoting a
 * default, which only promoting another can do, for a banner the site does
 * not know and for a folder that climbs out of the repository.
 */
test("a version's slug and a language's code sent to their edits are refused", async () => {
  const [version] = await db
    .select()
    .from(docVersions)
    .where(
      and(eq(docVersions.siteId, siteId), eq(docVersions.isDefault, true)),
    );
  const [locale] = await db
    .select()
    .from(docLocales)
    .where(and(eq(docLocales.siteId, siteId), eq(docLocales.isDefault, true)));
  if (!version || !locale) throw new Error("expected the site's defaults");

  for (const [field, value] of [
    ["slug", "2.0"],
    ["isDefault", false],
    ["banner", "sideways"],
    ["repositoryPath", "../elsewhere"],
  ] as const) {
    const res = await req(`/api/docs/versions/${version.id}`, {
      method: "PATCH",
      body: JSON.stringify({ label: "Half saved", [field]: value }),
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  for (const [field, value] of [
    ["code", "de"],
    ["isDefault", false],
    ["repositoryPath", "en/../.."],
  ] as const) {
    const res = await req(`/api/docs/locales/${locale.id}`, {
      method: "PATCH",
      body: JSON.stringify({ label: "Half saved", [field]: value }),
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }

  const [versionAfter] = await db
    .select()
    .from(docVersions)
    .where(eq(docVersions.id, version.id));
  const [localeAfter] = await db
    .select()
    .from(docLocales)
    .where(eq(docLocales.id, locale.id));
  expect(versionAfter?.label).toBe(version.label);
  expect(versionAfter?.slug).toBe(version.slug);
  expect(localeAfter?.label).toBe(locale.label);
  expect(localeAfter?.code).toBe(locale.code);
});

/**
 * The repository's token is never in a read.
 *
 * The site's read answered with the whole row, so anybody who could open the
 * docs screens — a read-only role among them — was handed the business's
 * repository credential in the JSON.
 */
test("the site's read says whether there is a token, never the token", async () => {
  await db
    .update(docSites)
    .set({ repositoryToken: "ghp_secret_for_this_test" })
    .where(eq(docSites.id, siteId));
  try {
    const res = await req("/api/docs/site");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("ghp_secret_for_this_test");
    expect(text).not.toContain("repositoryToken");
    expect(
      (JSON.parse(text) as { site: { hasToken: boolean } }).site.hasToken,
    ).toBe(true);
  } finally {
    await db
      .update(docSites)
      .set({ repositoryToken: null })
      .where(eq(docSites.id, siteId));
  }
});

/**
 * Saving the connection leaves alone what it was not sent.
 *
 * A missing `autoSync` read as on, and the screen never sends it — so every
 * save from the screen switched back on the syncing somebody had turned off.
 * A missing branch and folder read as "main" and "docs" the same way.
 */
test("saving the connection keeps the syncing, branch and folder it was not sent", async () => {
  const connect = (body: Record<string, unknown>) =>
    req("/api/docs/connection", { method: "PUT", body: JSON.stringify(body) });
  expect(
    (
      await connect({
        repository: "acme/handbook",
        branch: "trunk",
        path: "site",
        autoSync: false,
      })
    ).status,
  ).toBe(200);
  expect((await connect({ repository: "acme/handbook" })).status).toBe(200);
  const [site] = await db
    .select()
    .from(docSites)
    .where(eq(docSites.id, siteId));
  expect(site?.autoSync).toBe(false);
  expect(site?.repositoryBranch).toBe("trunk");
  expect(site?.repositoryPath).toBe("site");
});

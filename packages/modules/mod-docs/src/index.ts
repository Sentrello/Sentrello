/*
 * Loaded for its side effect: this module says which of its tables are
 * evidence of money and which are not, before it registers a policy that
 * sweeps one. `addRetention` refuses a table no repository has placed.
 */
import "./classification";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, desc, eq, ilike, or, sql } from "@sentrello/db";
import { asFlag, asTextOrNothing } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import {
  callerKey,
  defineMiddleware,
  defineModule,
  rateLimit,
  requestOrigin,
} from "@sentrello/module-sdk";
import type { Next, RouteContext } from "@sentrello/module-sdk";
import { GitHubError, normaliseRepository, testConnection } from "./github";
import { ensureSite, registerManagement } from "./manage";
import { registerDocsOnboarding } from "./onboarding";
import { render } from "./render";
import {
  docCategories,
  docImages,
  docLocales,
  docPages,
  docSites,
  docVersions,
} from "./schema";
import { buildSidebar, flatten } from "./sidebar";
import {
  type SiteRow,
  chromeOf,
  contentsOf,
  renderPage,
  resolve,
  search,
  siteFor,
  someSiteHasMoved,
} from "./site";
import { registerDocsSummary } from "./summary";
import {
  connectionFor,
  sourcesFor,
  syncDueSites,
  syncFromRepository,
} from "./sync";
import { url, escapeHtml, page } from "./theme";

/**
 * Documentation, published.
 *
 * The reference is a static site generator: markdown files in a repository,
 * compiled by a build step, deployed as HTML. That is an excellent product for
 * people who have a repository and a deploy. It is the wrong shape here, where
 * the business that wants to publish a page is the business that bought this,
 * and the person writing it has a login rather than a checkout.
 *
 * So the content is rows, the site is rendered per request, and the whole
 * reader-facing product — sidebar, versions, languages, search, admonitions,
 * tabs, code blocks, diagrams, dark mode — is reproduced without asking anyone
 * to run a build. What is deliberately not reproduced is a page being a
 * program; see render.ts.
 */

const ASSET_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
};

/** The instance's only organization, for a reader who has no session at all. */
/**
 * Whose documentation site answers on this hostname.
 *
 * **It has to fall back to the site that names no hostname**, which is the one
 * serving the instance's own address. It did not: a non-null hostname meant an
 * exact match or nothing, while `siteFor` beside it has always accepted the
 * catch-all as well. Two readings of one question, and `live` asks this one
 * first — so on an ordinary install, where a business publishes its handbook at
 * its own address and never points a domain at it, `robots.txt` said nothing
 * about `/docs` at all. A published, indexable documentation site, and the file
 * telling crawlers about it never mentioned it.
 *
 * A row naming the hostname still wins, so an instance can serve one site on a
 * domain of its own and another at its own address without either shadowing the
 * other. That ordering is the whole of the difference between the two.
 */
async function publicOrganizationId(
  hostname: string | null,
): Promise<string | undefined> {
  const [row] = await db
    .select({ organizationId: docSites.organizationId })
    .from(docSites)
    .where(
      hostname
        ? or(eq(docSites.hostname, hostname), sql`${docSites.hostname} is null`)
        : sql`true`,
    )
    .orderBy(sql`${docSites.hostname} is null`)
    .limit(1);
  return row?.organizationId;
}

export default defineModule({
  id: "docs",
  tier: "module",
  requires: [],
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_docs",
  },
  ui: `${import.meta.dir}/../ui/index.js`,
  register(ctx) {
    /**
     * Checked per request as well as at load.
     *
     * The loader already refuses this bundle on an unentitled instance — that
     * is the first layer. This is the second: a licence can lapse while the
     * process is running, and the moment it does the writing side should stop
     * existing rather than answer until the next restart. 404 rather than
     * 403, so an unlicensed instance looks the same as one that never had
     * the bundle.
     *
     * Only the writing side. The published site at /docs stays up whatever
     * the licence says: it belongs to the business's readers, and a billing
     * lapse must not become an outage for them.
     *
     * The predicate is the loader's own: the module's id. If this bundle
     * ever gains `includedWith`, this check gains it too, or the routes of a
     * paying customer vanish while their licence stands.
     */
    const moduleOnly = defineMiddleware(async (c, next) => {
      if (!ctx.entitled({ module: "docs" })) return c.notFound();
      await next();
    });

    /*
     * A published documentation site is meant to be found.
     *
     * The rest of an instance is not, so `/robots.txt` refuses everything and
     * this is one of the two exceptions. The sitemap goes with it: a site whose
     * pages a search engine has to discover by following links is one where the
     * page nobody links to never gets read.
     *
     * `/docs` is the customer's own site, which is why the nav entry below is
     * called `documentation` instead.
     */
    ctx.registerCrawlable({
      prefix: "/docs",
      sitemap: "/docs/sitemap.xml",
      /*
       * And only once there is a site, on this host, that its owner wants
       * found. Declared at load, this used to say `Allow: /docs` and advertise
       * a sitemap on every instance the module was entitled on — 404 on a
       * fresh one, and an invitation to crawl a site somebody had deliberately
       * marked not indexable.
       */
      live: async (hostname) => {
        const organizationId = await publicOrganizationId(hostname);
        if (!organizationId) return false;
        const site = await siteFor(organizationId, hostname);
        return Boolean(site?.indexable);
      },
      /*
       * And a site that names a hostname holds it.
       *
       * One instance answers on several names and a proxy decides what each one
       * reaches. Where a business has pointed a domain at its documentation,
       * that domain serves the documentation — so every other surface on the
       * instance was being advertised there as well, and `/shop` on a
       * documentation host is a 404. Harmless as an allow; less so once the Shop
       * published a sitemap, because robots.txt was then naming a sitemap
       * address that does not resolve.
       *
       * **The named row only.** `siteFor` falls back to a site with no hostname,
       * which is the catch-all serving the instance's own address, and that one
       * claims nothing: it shares the name with the application and whatever
       * else is published there. A row that spells the hostname out is somebody
       * having said this name is for the documentation.
       */
      only: async (hostname) => {
        if (!hostname) return false;
        const organizationId = await publicOrganizationId(hostname);
        if (!organizationId) return false;
        const site = await siteFor(organizationId, hostname);
        return site?.hostname === hostname;
      },
    });

    registerDocsOnboarding(ctx);
    registerDocsSummary(ctx);

    ctx.registerNav({
      /**
       * `documentation`, not `docs`, because the customer's own site is at
       * `/docs`.
       *
       * The two collided: the module publishes the business's documentation
       * at `basePath`, which defaults to `/docs`, and the server answers that
       * before the application does. Moving about inside the app worked,
       * being client-side — but a refresh, a bookmark or a shared link to the
       * Documentation screen got a 404 from the public site instead.
       *
       * The public address is the one that matters and `/docs` is where a
       * reader expects it, so the screen moved rather than the site. The
       * module's own id stays `docs`: it is the entitlement on every licence,
       * the name of the bundle on disk and the prefix of every table.
       */
      id: "documentation",
      label: "Documentation",
      order: 62,
      /*
       * Work, not Business.
       *
       * "Business" held this and nothing else, and a group of one is a heading
       * doing no gathering — it was also unranked, so it rendered below
       * Settings. Publishing what a business knows is work it does, beside the
       * diary and the projects.
       */
      group: "Work",
      icon: "book-open",
      requires: { docs: ["read"] },
    });
    ctx.registerPermission("docs");

    for (const page of [
      { id: "docs-pages", label: "Pages", icon: "file-text" },
      { id: "docs-site", label: "Site", icon: "book-open" },
      { id: "docs-settings", label: "Settings", icon: "settings" },
    ].entries()) {
      ctx.registerNav({
        ...page[1],
        // Beside its parent: `order` sorts the whole nav, not each module.
        order: 62 + (page[0] + 1) / 100,
        parent: "documentation",
        group: "Work",
        requires: { docs: ["read"] },
      });
    }

    const { app } = ctx;

    // ---------------------------------------------------------------------
    // The public site. No session, by design.
    // ---------------------------------------------------------------------

    /**
     * Which site this request is asking for, and what it wants inside it.
     *
     * `basePath` is a column, a field on the settings route, refused where it
     * would shadow a screen, and the thing every link on every page is built
     * from — and these routes were registered at the literal string `/docs`.
     * Their own comment said the pattern "matched everything under the base
     * path", which is what the author believed and is only true of the default.
     *
     * So a business that moved its site to `/handbook` got one whose every link,
     * whose search box and whose sitemap pointed at `/handbook/…` and whose
     * instance answered none of it, while the pages sat at `/docs/…` where only a
     * guess would find them. Stored, validated, and never served.
     *
     * Read off the path rather than out of a route parameter, so one answer
     * serves both the registration at `/docs` and the broad pair that finds a
     * site which has moved.
     */
    type Where =
      | { kind: "none" }
      | { kind: "elsewhere" }
      | { kind: "here"; site: SiteRow; rest: string };

    // biome-ignore lint/suspicious/noExplicitAny: the host's context type
    async function siteAt(c: any): Promise<Where> {
      const hostname = c.req.header("host")?.split(":")[0] ?? null;
      const organizationId = await publicOrganizationId(hostname);
      if (!organizationId) return { kind: "none" };
      const site = await siteFor(organizationId, hostname);
      if (!site) return { kind: "none" };

      let path = new URL(c.req.url).pathname;
      try {
        path = decodeURIComponent(path);
      } catch {
        // A malformed escape is not a page here. Left as it arrived, which
        // matches nothing and falls through.
      }
      path = path.replace(/\/+$/, "") || "/";
      const base = (site.basePath ?? "/docs").replace(/\/+$/, "") || "/";

      if (base === "/") {
        return {
          kind: "here",
          site: site as SiteRow,
          rest: path.replace(/^\/+/, ""),
        };
      }
      if (path === base)
        return { kind: "here", site: site as SiteRow, rest: "" };
      if (path.startsWith(`${base}/`)) {
        return {
          kind: "here",
          site: site as SiteRow,
          rest: path.slice(base.length + 1),
        };
      }
      return { kind: "elsewhere" };
    }

    /**
     * The maths and diagram libraries, from this instance rather than a CDN.
     *
     * Read off disk on request and cached hard by the browser. Serving them
     * here rather than linking out is what keeps a customer's readers from
     * being logged by somebody else, and what makes the site work behind a
     * firewall that does not let anything out.
     */
    // biome-ignore lint/suspicious/noExplicitAny: the host's context type
    async function serveAsset(c: any, requested: string, site: SiteRow) {
      /*
       * A picture a synced page brought with it.
       *
       * Looked up by the site and the hash of its bytes, nothing else: the
       * name is the content, so it is cached for good, and a hash nobody
       * synced is the same 404 as a file this module never shipped.
       */
      const picture = requested.match(/^images\/([0-9a-f]{64})\.webp$/);
      if (picture) {
        const [row] = await db
          .select({ bytes: docImages.bytes })
          .from(docImages)
          .where(
            and(
              eq(docImages.siteId, site.id),
              eq(docImages.organizationId, site.organizationId),
              eq(docImages.hash, picture[1] as string),
            ),
          )
          .limit(1);
        if (!row) return c.notFound();
        return new Response(new Uint8Array(row.bytes), {
          headers: {
            "content-type": "image/webp",
            "x-content-type-options": "nosniff",
            "cache-control": "public, max-age=31536000, immutable",
          },
        });
      }

      // Only the names this module ships. Anything else, including anything
      // with a `..` in it, is not a file this route knows about.
      if (
        !/^(fonts\/)?[a-zA-Z0-9._-]+$/.test(requested) ||
        requested.includes("..")
      ) {
        return c.notFound();
      }
      const extension = requested.slice(requested.lastIndexOf("."));
      const type = ASSET_TYPES[extension];
      if (!type) return c.notFound();

      const file = Bun.file(`${import.meta.dir}/../assets/${requested}`);
      if (!(await file.exists())) return c.notFound();
      return new Response(file, {
        headers: {
          "content-type": type,
          // Versioned by the release, immutable within it.
          "cache-control": "public, max-age=604800, immutable",
        },
      });
    }

    /*
     * The one public route here that is work rather than a lookup.
     *
     * Serving a page reads a row. Searching runs `websearch_to_tsquery` and
     * ranks every published page of a version against it, and it is reachable
     * by anybody on a published documentation site — so a limit, at sixty a
     * minute per caller, which is a reader typing into a search box as fast as
     * a reader can and nothing like a script.
     *
     * The rest of the surface is deliberately unlimited. A page, an asset, the
     * sitemap: those are what a documentation site is *for*, they are cached,
     * and a crawler asking steadily for all of them is the point rather than
     * the problem.
     */
    const SEARCHES = 60;
    const SEARCH_WINDOW_MS = 60_000;

    // biome-ignore lint/suspicious/noExplicitAny: the host's context type
    async function serveSearch(c: any, site: SiteRow) {
      if (
        !rateLimit(`docs-search:${callerKey(c)}`, SEARCHES, SEARCH_WINDOW_MS)
          .allowed
      ) {
        return c.json({ results: [] }, 429);
      }
      const resolved = await resolve(
        site,
        c.req.query("version") ?? null,
        c.req.query("locale") ?? null,
      );
      if (!resolved) return c.json({ results: [] });
      return c.json({
        results: await search(resolved, c.req.query("q") ?? ""),
      });
    }

    /** robots.txt and a sitemap, so the site can be found or told not to be. */
    // biome-ignore lint/suspicious/noExplicitAny: the host's context type
    async function serveSitemap(c: any, site: SiteRow) {
      if (!site.indexable) return c.notFound();

      // The scheme the reader used, not the one nginx used to reach us — see
      // `requestOrigin`, which a page's canonical link now shares so the two
      // cannot disagree about where a page lives.
      /*
       * No Host header, no absolute URL, no sitemap. Every `<loc>` has to be
       * absolute, and inventing an origin would publish a map of addresses
       * nobody can fetch.
       */
      const origin = requestOrigin(c);
      if (!origin) return c.notFound();
      const versions = await db
        .select()
        .from(docVersions)
        .where(eq(docVersions.siteId, site.id));
      const rows = await db
        .select({
          slug: docPages.slug,
          versionId: docPages.versionId,
          updatedAt: docPages.updatedAt,
        })
        .from(docPages)
        .where(
          and(
            eq(docPages.siteId, site.id),
            eq(docPages.draft, false),
            eq(docPages.unlisted, false),
          ),
        );
      const bySlug = new Map(versions.map((v) => [v.id, v.slug]));
      const body = rows
        .map((row) => {
          const address = `${origin}${url(site.basePath, bySlug.get(row.versionId) ?? "", row.slug)}`;
          return `<url><loc>${escapeHtml(address)}</loc><lastmod>${row.updatedAt.toISOString().slice(0, 10)}</lastmod></url>`;
        })
        .join("");
      return c.text(
        `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</urlset>`,
        200,
        { "content-type": "application/xml; charset=utf-8" },
      );
    }

    /**
     * Whatever the site asked for, wherever the site is.
     *
     * One entry point for the page, the search box, the sitemap and the assets,
     * because the address of all four moves together with `basePath`.
     */
    // biome-ignore lint/suspicious/noExplicitAny: the host's context type
    function inside(c: any, at: { site: SiteRow; rest: string }) {
      const { site, rest } = at;
      if (rest === "_search") return serveSearch(c, site);
      if (rest === "sitemap.xml") return serveSitemap(c, site);
      if (rest.startsWith("_assets/")) {
        return serveAsset(c, rest.slice("_assets/".length), site);
      }
      return servePublic(c, site, rest);
    }

    /*
     * The default, and anywhere else the business put it.
     *
     * `/docs` stays registered because that is where readers expect a site and
     * where every existing one already is. The pair after it exists for a site
     * that has moved: one unknown segment and everything under it, which is the
     * broadest shape of route in the product, so it declines by calling `next()`
     * the moment the path is not this site's own. The Links module claims the
     * root the same way and for the same reason.
     *
     * Both spellings of each, because `/docs/:rest{.*}` does not match `/docs` —
     * the pattern needs the slash, and without the bare form the front door of
     * the whole site falls through to the application's own shell.
     */
    const atTheDefault = async (c: RouteContext, next: Next) => {
      const at = await siteAt(c);
      // A site that has moved is no longer here; no site at all is the 404 this
      // has always answered.
      if (at.kind === "elsewhere") return next();
      if (at.kind === "none") return c.notFound();
      return inside(c, at);
    };
    /*
     * Nothing has moved: this is not a documentation site, and the request is
     * somebody else's. One remembered boolean, forgotten the moment a base path
     * is written — see `someSiteHasMoved`, which explains why this is not a
     * query on the hot path of every screen in the product.
     */
    const whereverItIs = async (c: RouteContext, next: Next) => {
      if (!(await someSiteHasMoved())) return next();
      const at = await siteAt(c);
      return at.kind === "here" ? inside(c, at) : next();
    };

    /*
     * The three named paths stay registered in their own right, at the default.
     *
     * They could all be reached through the catch-all below — `inside` routes by
     * the remaining path either way — but a route that exists only inside another
     * handler is invisible to the sweeps that read this module's route table, and
     * `public-surface.test.ts` and `gates.test.ts` are what say out loud that the
     * search box, the sitemap and the assets answer a stranger on purpose. A
     * guard that cannot see a door is not guarding it.
     */
    app.get("/docs/_assets/:file{.+}", atTheDefault);
    app.get("/docs/_search", async (c: RouteContext, next: Next) => {
      const at = await siteAt(c);
      if (at.kind === "elsewhere") return next();
      // The same empty answer a hostname with no site has always given, rather
      // than a 404 that says whether one exists.
      if (at.kind === "none") return c.json({ results: [] });
      return serveSearch(c, at.site);
    });
    app.get("/docs/sitemap.xml", atTheDefault);
    app.get("/docs", atTheDefault);
    app.get("/docs/:rest{.*}", atTheDefault);
    app.get("/:base", whereverItIs);
    app.get("/:base/:rest{.*}", whereverItIs);

    // biome-ignore lint/suspicious/noExplicitAny: the host's context type
    async function servePublic(c: any, site: SiteRow, asked: string) {
      const rest = asked.replace(/^\/+|\/+$/g, "");
      const requestedLocale = c.req.query("locale") ?? null;

      // The first segment is a version when it names one, and part of the
      // page's address when it does not. Resolving with no version first is
      // what tells us which.
      const segments = rest.split("/").filter(Boolean);
      const versions = await db
        .select({ slug: docVersions.slug })
        .from(docVersions)
        .where(eq(docVersions.siteId, site.id));
      const versionSlugs = new Set(versions.map((v) => v.slug).filter(Boolean));
      const versionSlug =
        segments[0] && versionSlugs.has(segments[0]) ? segments[0] : null;
      const path = (versionSlug ? segments.slice(1) : segments).join("/");

      const resolved = await resolve(site, versionSlug, requestedLocale);
      if (!resolved) return c.notFound();

      const chrome = chromeOf(site as SiteRow);

      // The home page of a version: its default page, or the first one there
      // is. A site whose root 404s looks broken before a reader has read a
      // word of it.
      if (path === "") {
        const { categories, pages } = await contentsOf(resolved, false);
        const first = flatten(buildSidebar(categories, pages), pages)[0];
        if (!first) return c.notFound();
        return c.redirect(
          url(chrome.basePath, resolved.version.slug, first.slug),
        );
      }

      if (path.startsWith("category/")) {
        return categoryIndex(c, resolved, path.slice("category/".length));
      }
      if (path === "tags" || path.startsWith("tags/")) {
        return tagsPage(
          c,
          resolved,
          path === "tags" ? null : path.slice("tags/".length),
        );
      }

      const html = await renderPage(resolved, path, {
        origin: requestOrigin(c),
      });
      if (!html) return notFoundPage(c, resolved);
      return c.html(html);
    }

    // ---------------------------------------------------------------------
    // Writing. Behind the session and the permission, like every other module.
    // ---------------------------------------------------------------------

    app.get(
      "/api/docs/site",
      requireSession(),
      requirePermission({ docs: ["read"] }),
      moduleOnly,
      async (c) => {
        const organizationId = activeOrganizationId(c.get("session"));
        const [site] = await db
          .select()
          .from(docSites)
          .where(eq(docSites.organizationId, organizationId))
          .limit(1);
        if (!site) return c.json({ site: null, versions: [], locales: [] });

        const [versions, locales] = await Promise.all([
          db
            .select()
            .from(docVersions)
            .where(eq(docVersions.siteId, site.id))
            .orderBy(asc(docVersions.position)),
          db
            .select()
            .from(docLocales)
            .where(eq(docLocales.siteId, site.id))
            .orderBy(asc(docLocales.position)),
        ]);
        /*
         * Everything but the repository's token. This answered with the whole
         * row, so anybody who could read the docs screens — a read-only role —
         * was handed the business's repository credential in the JSON. The
         * connection's own read says only whether there is one, and so does
         * this.
         */
        const { repositoryToken, ...shown } = site;
        return c.json({
          site: { ...shown, hasToken: Boolean(repositoryToken) },
          versions,
          locales,
        });
      },
    );

    app.get(
      "/api/docs/pages",
      requireSession(),
      requirePermission({ docs: ["read"] }),
      moduleOnly,
      async (c) => {
        const organizationId = activeOrganizationId(c.get("session"));
        const versionId = c.req.query("versionId");
        const search = (c.req.query("q") ?? "").trim();

        /**
         * The list machinery's contract on top of what this route always
         * took: `q` against the title and the address, `sort`/`order` from
         * an allow-list, `page`/`perPage`, and a `total` beside the rows.
         * The default order stays the sidebar's own, because "did my page
         * land where I put it" is the question this screen answers. A
         * caller that never asks for a page still gets every row.
         */
        const where = and(
          eq(docPages.organizationId, organizationId),
          ...(versionId ? [eq(docPages.versionId, versionId)] : []),
          ...(search
            ? [
                or(
                  ilike(docPages.title, `%${search}%`),
                  ilike(docPages.slug, `%${search}%`),
                ),
              ]
            : []),
        );

        const direction = c.req.query("order") === "desc" ? desc : asc;
        const sortFields = {
          position: direction(docPages.position),
          title: direction(docPages.title),
          updatedAt: direction(docPages.updatedAt),
        };
        /*
         * Each with the id behind it. Two pages sharing a position, a title or
         * a stamp come back in either order, and an offset counted over an
         * order that moves shows one of them twice and the other never.
         */
        const sortKey = c.req.query("sort") ?? "position";
        const ordering = Object.hasOwn(sortFields, sortKey)
          ? sortFields[sortKey as keyof typeof sortFields]
          : sortFields.position;

        const paged = c.req.query("page") ?? c.req.query("perPage");
        const perPage = Math.min(
          100,
          Math.max(
            1,
            Number.parseInt(c.req.query("perPage") ?? "25", 10) || 25,
          ),
        );
        const page = Math.max(
          1,
          Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
        );

        const [rows, [counted]] = await Promise.all([
          paged
            ? db
                .select()
                .from(docPages)
                .where(where)
                .orderBy(ordering, direction(docPages.id))
                .limit(perPage)
                .offset((page - 1) * perPage)
            : db
                .select()
                .from(docPages)
                .where(where)
                .orderBy(ordering, direction(docPages.id)),
          db
            .select({ total: sql<number>`count(*)::int` })
            .from(docPages)
            .where(where),
        ]);
        return c.json({ pages: rows, total: counted?.total ?? 0 });
      },
    );

    app.get(
      "/api/docs/categories",
      requireSession(),
      requirePermission({ docs: ["read"] }),
      moduleOnly,
      async (c) => {
        const organizationId = activeOrganizationId(c.get("session"));
        const rows = await db
          .select()
          .from(docCategories)
          .where(eq(docCategories.organizationId, organizationId))
          .orderBy(asc(docCategories.position));
        return c.json({ categories: rows });
      },
    );

    /**
     * Keeping a connected repository current.
     *
     * Hourly, and once at boot so a freshly installed instance has its
     * documentation before anybody goes looking for it rather than at the top
     * of the next hour.
     */
    ctx.registerJob({
      name: "sync",
      cron: "17 * * * *",
      runAtBoot: true,
      // Re-checked per run, not just at boot: the schedule keeps firing
      // after a licence lapses, and a sync that still publishes is the paid
      // feature working unattended.
      handler: async () => {
        if (!ctx.entitled({ module: "docs" })) {
          return { skipped: "not entitled" };
        }
        return syncDueSites();
      },
    });

    // Versions, languages and how the site looks — everything about it that is
    // not its content.
    registerManagement(ctx, moduleOnly);

    // --- the repository connection -----------------------------------------
    //
    // Authorise, choose, test, then sync — configured on a screen, the same as
    // connecting a payment processor. The one thing that never travels back
    // out of here is the token.

    app.get(
      "/api/docs/connection",
      requireSession(),
      requirePermission({ docs: ["read"] }),
      moduleOnly,
      async (c) => {
        const organizationId = activeOrganizationId(c.get("session"));
        const [site] = await db
          .select()
          .from(docSites)
          .where(eq(docSites.organizationId, organizationId))
          .limit(1);
        if (!site) return c.json({ connection: null });

        return c.json({
          connection: {
            repository: site.repository,
            branch: site.repositoryBranch,
            path: site.repositoryPath,
            // Whether a token is set, never the token. A settings screen that
            // can read a secret back out is a settings screen that leaks it to
            // anyone who can open it.
            hasToken: Boolean(site.repositoryToken),
            autoSync: site.autoSync,
            lastSyncAt: site.lastSyncAt,
            lastSyncStatus: site.lastSyncStatus,
            lastSyncMessage: site.lastSyncMessage,
            lastSyncProblems: site.lastSyncProblems,
          },
        });
      },
    );

    app.put(
      "/api/docs/connection",
      requireSession(),
      requirePermission({ docs: ["update"] }),
      moduleOnly,
      async (c) => {
        const organizationId = activeOrganizationId(c.get("session"));
        const body = await c.req.json().catch(() => ({}));

        const repository = normaliseRepository(
          asText(body.repository, "repository"),
        );
        if (!repository) {
          return c.json(
            {
              error:
                "that does not look like a GitHub repository — use owner/name",
            },
            400,
          );
        }

        /*
         * Connecting a repository makes the site, if there is not one yet.
         *
         * This is the door the empty state points at — *Connect a repository on
         * the Settings page and sync once* — and it answered 404 for anybody who
         * followed that instruction on a new instance. The site screen beside it
         * creates one as well, so whichever of the two somebody reaches first
         * works; `ensureSite` is the one place that decides what a new site
         * looks like.
         */
        const site = await ensureSite(organizationId, "Documentation");

        // An empty token field means "leave it alone", not "remove it".
        // Otherwise saving any other setting would silently disconnect a
        // private repository, and the screen cannot show the token back to
        // prove otherwise.
        const token = asTextOrNothing(body.token, "token")?.trim() || undefined;

        await db
          .update(docSites)
          .set({
            repository,
            /*
             * What is left out is left as it is. A missing branch read as
             * "main", a missing path as "docs" and a missing autoSync as on —
             * and the screen never sends autoSync, so every save from it
             * switched back on the syncing somebody had turned off.
             */
            repositoryBranch:
              body.branch === undefined
                ? site.repositoryBranch
                : asText(body.branch, "branch", "main").trim() || "main",
            repositoryPath:
              body.path === undefined
                ? site.repositoryPath
                : asText(body.path, "path", "docs")
                    .trim()
                    .replace(/^\/+|\/+$/g, ""),
            ...(token === undefined ? {} : { repositoryToken: token }),
            ...(asFlag(body.removeToken, "removeToken", false)
              ? { repositoryToken: null }
              : {}),
            autoSync: asFlag(body.autoSync, "autoSync", site.autoSync),
            updatedAt: new Date(),
          })
          .where(eq(docSites.id, site.id));

        return c.json({ ok: true, repository });
      },
    );

    /**
     * Test the connection before trusting it.
     *
     * Its own route because a connection that is saved and broken is worse
     * than one that was never saved: the first sync fails at some later hour
     * with nobody watching, and the documentation site is simply empty.
     */
    app.post(
      "/api/docs/connection/test",
      requireSession(),
      requirePermission({ docs: ["update"] }),
      moduleOnly,
      async (c) => {
        const organizationId = activeOrganizationId(c.get("session"));
        const [site] = await db
          .select()
          .from(docSites)
          .where(eq(docSites.organizationId, organizationId))
          .limit(1);
        if (!site?.repository) {
          return c.json(
            { ok: false, error: "no repository is connected" },
            400,
          );
        }

        try {
          const check = await testConnection({
            repository: site.repository,
            branch: site.repositoryBranch,
            path: site.repositoryPath,
            token: site.repositoryToken,
          });
          return c.json(check);
        } catch (err) {
          const problem =
            err instanceof GitHubError
              ? err.message
              : `Could not test the connection: ${(err as Error).message}`;
          return c.json({ ok: false, error: problem }, 200);
        }
      },
    );

    /** Pull the documentation in now. */
    app.post(
      "/api/docs/sync",
      requireSession(),
      requirePermission({ docs: ["update"] }),
      moduleOnly,
      async (c) => {
        const organizationId = activeOrganizationId(c.get("session"));
        const [site] = await db
          .select()
          .from(docSites)
          .where(eq(docSites.organizationId, organizationId))
          .limit(1);
        if (!site?.repository) {
          return c.json({ error: "no repository is connected" }, 400);
        }

        /*
         * Every version and language the site can be filled from.
         *
         * This synced the default version and the default locale and nothing
         * else, so a second version could be created, would show in the
         * reader's dropdown, and could never be given a single page.
         */
        const sources = await sourcesFor(site.id);
        if (sources.length === 0)
          return c.json(
            { error: "this site has no version to sync into" },
            400,
          );

        try {
          const totals = { pages: 0, categories: 0, removed: 0 };
          const problems: string[] = [];
          for (const { version, locale } of sources) {
            const outcome = await syncFromRepository(
              organizationId,
              site.id,
              version.id,
              locale?.code ?? "en",
              connectionFor(site, version, locale ?? undefined),
            );
            totals.pages += outcome.pages;
            totals.categories += outcome.categories;
            totals.removed += outcome.removed;
            /*
             * Whose problem it is, said out loud. One line saying a heading
             * is missing, on a site with four versions in three languages,
             * sends somebody through twelve folders looking for it.
             */
            const where = [version.label, locale?.code]
              .filter(Boolean)
              .join(" · ");
            problems.push(
              ...outcome.problems.map((problem) =>
                sources.length > 1 ? `${where}: ${problem}` : problem,
              ),
            );
          }
          return c.json({ ok: true, ...totals, problems });
        } catch (err) {
          const problem =
            err instanceof GitHubError
              ? err.message
              : `The sync failed: ${(err as Error).message}`;
          // Written down, so the settings screen can say what happened rather
          // than showing a sync that simply never finished.
          await db
            .update(docSites)
            .set({
              lastSyncAt: new Date(),
              lastSyncStatus: "failed",
              lastSyncMessage: problem,
            })
            .where(eq(docSites.id, site.id));
          return c.json({ ok: false, error: problem }, 200);
        }
      },
    );

    /** A preview of an unsaved page, so a writer can see it before publishing. */
    app.post(
      "/api/docs/preview",
      requireSession(),
      requirePermission({ docs: ["update"] }),
      moduleOnly,
      async (c) => {
        const body = await c.req.json().catch(() => ({}));
        const markdown = asTextOrNothing(body.body, "body") ?? "";
        const rendered = render(markdown);
        return c.json({
          html: rendered.html,
          toc: rendered.toc,
          usesMath: rendered.usesMath,
          usesMermaid: rendered.usesMermaid,
        });
      },
    );
  },
});

/** The page a category with a generated index opens. */
async function categoryIndex(
  c: Parameters<
    Parameters<typeof defineModule>[0]["register"]
  >[0]["app"] extends never
    ? never
    : // biome-ignore lint/suspicious/noExplicitAny: the host's context type
      any,
  resolved: Awaited<ReturnType<typeof resolve>> & object,
  slug: string,
) {
  const { categories, pages } = await contentsOf(resolved, false);
  const category = categories.find((row) => row.slug === slug);
  if (!category) return notFoundPage(c, resolved);

  const chrome = chromeOf(resolved.site);
  const inside = pages.filter(
    (p) => p.categoryId === category.id && !p.unlisted,
  );
  const children = categories.filter((cat) => cat.parentId === category.id);

  const cards = [
    ...children.map((child) => ({
      title: child.label,
      href: url(
        chrome.basePath,
        resolved.version.slug,
        `category/${child.slug}`,
      ),
      description: child.description,
    })),
    ...inside.map((row) => ({
      title: row.sidebarLabel ?? row.title,
      href: url(chrome.basePath, resolved.version.slug, row.slug),
      description: row.description,
    })),
  ];

  const tree = buildSidebar(categories, pages);
  return c.html(
    page({
      site: chrome,
      title: category.label,
      description: category.description,
      canonical: null,
      image: null,
      keywords: [],
      sidebar: tree,
      currentSlug: `category/${category.slug}`,
      versionPrefix: resolved.version.slug,
      versions: resolved.versions.map((v) => ({
        label: v.label,
        slug: v.slug,
        isActive: v.id === resolved.version.id,
      })),
      locales: resolved.locales.map((l) => ({
        code: l.code,
        label: l.label,
        direction: l.direction === "rtl" ? ("rtl" as const) : ("ltr" as const),
        isActive: l.code === resolved.locale,
      })),
      banner: null,
      breadcrumbs: [{ label: category.label, href: null }],
      body: `<h1>${escapeHtml(category.label)}</h1>${
        category.description ? `<p>${escapeHtml(category.description)}</p>` : ""
      }<div class="doc-cards">${cards
        .map(
          (card) =>
            `<a class="doc-card" href="${card.href}"><strong>${escapeHtml(
              card.title,
            )}</strong>${card.description ? `<span>${escapeHtml(card.description)}</span>` : ""}</a>`,
        )
        .join("")}</div>`,
      toc: [],
      tocRange: [2, 3],
      hideToc: true,
      tags: [],
      lastUpdated: null,
      editUrl: null,
      pagination: { previous: null, next: null },
      needs: { usesMath: false, usesMermaid: false },
      searchEndpoint: url(chrome.basePath, "_search"),
    }),
  );
}

/** Every tag, or every page carrying one. */
async function tagsPage(
  // biome-ignore lint/suspicious/noExplicitAny: the host's context type
  c: any,
  resolved: Awaited<ReturnType<typeof resolve>> & object,
  tag: string | null,
) {
  const { categories, pages } = await contentsOf(resolved, false);
  const chrome = chromeOf(resolved.site);
  const rows = await db
    .select({
      slug: docPages.slug,
      title: docPages.title,
      description: docPages.description,
      tags: docPages.tags,
    })
    .from(docPages)
    .where(
      and(
        eq(docPages.versionId, resolved.version.id),
        eq(docPages.locale, resolved.locale),
        eq(docPages.draft, false),
        eq(docPages.unlisted, false),
      ),
    );

  const wanted = tag ? decodeURIComponent(tag) : null;
  const body = wanted
    ? (() => {
        const matching = rows.filter((row) => row.tags.includes(wanted));
        return (
          `<h1>Pages tagged “${escapeHtml(wanted)}”</h1>` +
          `<div class="doc-cards">${matching
            .map(
              (row) =>
                `<a class="doc-card" href="${url(chrome.basePath, resolved.version.slug, row.slug)}"><strong>${escapeHtml(
                  row.title,
                )}</strong>${row.description ? `<span>${escapeHtml(row.description)}</span>` : ""}</a>`,
            )
            .join("")}</div>`
        );
      })()
    : (() => {
        const counts = new Map<string, number>();
        for (const row of rows) {
          for (const each of row.tags)
            counts.set(each, (counts.get(each) ?? 0) + 1);
        }
        const sorted = [...counts.entries()].sort((a, b) =>
          a[0].localeCompare(b[0]),
        );
        return `<h1>Tags</h1><div class="doc-tags">${sorted
          .map(
            ([name, count]) =>
              `<a class="doc-tag" href="${url(chrome.basePath, resolved.version.slug, "tags", encodeURIComponent(name))}">${escapeHtml(
                name,
              )} (${count})</a>`,
          )
          .join("")}</div>`;
      })();

  return c.html(
    page({
      site: chrome,
      title: wanted ? `Tagged “${wanted}”` : "Tags",
      description: null,
      canonical: null,
      image: null,
      keywords: [],
      sidebar: buildSidebar(categories, pages),
      currentSlug: "",
      versionPrefix: resolved.version.slug,
      versions: resolved.versions.map((v) => ({
        label: v.label,
        slug: v.slug,
        isActive: v.id === resolved.version.id,
      })),
      locales: resolved.locales.map((l) => ({
        code: l.code,
        label: l.label,
        direction: l.direction === "rtl" ? ("rtl" as const) : ("ltr" as const),
        isActive: l.code === resolved.locale,
      })),
      banner: null,
      breadcrumbs: [],
      body,
      toc: [],
      tocRange: [2, 3],
      hideToc: true,
      tags: [],
      lastUpdated: null,
      editUrl: null,
      pagination: { previous: null, next: null },
      needs: { usesMath: false, usesMermaid: false },
      searchEndpoint: url(chrome.basePath, "_search"),
    }),
  );
}

/** A 404 that still looks like the site, and still has the sidebar. */
async function notFoundPage(
  // biome-ignore lint/suspicious/noExplicitAny: the host's context type
  c: any,
  resolved: Awaited<ReturnType<typeof resolve>> & object,
) {
  const { categories, pages } = await contentsOf(resolved, false);
  const chrome = chromeOf(resolved.site);
  return c.html(
    page({
      site: chrome,
      title: "Page not found",
      description: null,
      canonical: null,
      image: null,
      keywords: [],
      sidebar: buildSidebar(categories, pages),
      currentSlug: "",
      versionPrefix: resolved.version.slug,
      versions: resolved.versions.map((v) => ({
        label: v.label,
        slug: v.slug,
        isActive: v.id === resolved.version.id,
      })),
      locales: resolved.locales.map((l) => ({
        code: l.code,
        label: l.label,
        direction: l.direction === "rtl" ? ("rtl" as const) : ("ltr" as const),
        isActive: l.code === resolved.locale,
      })),
      banner: null,
      breadcrumbs: [],
      body: "<h1>Page not found</h1><p>The page you asked for is not here. It may have been renamed, or it may belong to a different version of the documentation.</p>",
      toc: [],
      tocRange: [2, 3],
      hideToc: true,
      tags: [],
      lastUpdated: null,
      editUrl: null,
      pagination: { previous: null, next: null },
      needs: { usesMath: false, usesMermaid: false },
      searchEndpoint: url(chrome.basePath, "_search"),
    }),
    404,
  );
}

import { and, asc, db, eq, inArray, or, sql } from "@sentrello/db";
import { render } from "./render";
import {
  docCategories,
  docLocales,
  docPages,
  docSites,
  docVersions,
} from "./schema";
import {
  type CategoryRow,
  type PageRow,
  breadcrumbs,
  buildSidebar,
  flatten,
  neighbours,
} from "./sidebar";
import {
  url,
  type FooterColumn,
  type NavItem,
  type SiteChrome,
  escapeHtml,
  page,
} from "./theme";

/**
 * Reading a documentation site out of the database and turning it into pages.
 *
 * The public half of this module. Everything here runs for a reader who is not
 * signed in and never will be, so it takes an organization id from the request
 * rather than from a session — which is why every query below carries one
 * explicitly, and why there is a test that says a draft never leaves this file.
 */

export interface SiteRow {
  id: string;
  organizationId: string;
  title: string;
  tagline: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  hostname: string | null;
  basePath: string;
  navbar: unknown;
  footer: unknown;
  footerCopyright: string | null;
  footerStyle: string;
  announcement: unknown;
  defaultColorMode: string;
  colorModeSwitch: boolean;
  respectPrefersColorScheme: boolean;
  primaryColor: string;
  fontFamily: string | null;
  sidebarHideable: boolean;
  sidebarAutoCollapse: boolean;
  showBreadcrumbs: boolean;
  showLastUpdated: boolean;
  editUrlTemplate: string | null;
  indexable: boolean;
}

/**
 * Navbar and footer come out of a JSON column, which means they come out as
 * whatever was last written there. Anything that is not the shape this expects
 * is dropped rather than rendered — a malformed settings row should cost the
 * navbar, never the page.
 */
export function navItems(value: unknown): NavItem[] {
  if (!Array.isArray(value)) return [];
  const out: NavItem[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.label !== "string") continue;
    const children = navItems(item.items);
    out.push({
      label: item.label,
      href: typeof item.href === "string" ? item.href : "#",
      ...(typeof item.position === "string" ? { position: item.position } : {}),
      ...(children.length ? { items: children } : {}),
    });
  }
  return out;
}

export function footerColumns(value: unknown): FooterColumn[] {
  if (!Array.isArray(value)) return [];
  const out: FooterColumn[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const column = entry as Record<string, unknown>;
    if (typeof column.title !== "string") continue;
    const items = Array.isArray(column.items) ? column.items : [];
    out.push({
      title: column.title,
      items: items
        .filter(
          (i): i is { label: string; href: string } =>
            typeof i === "object" &&
            i !== null &&
            typeof (i as { label?: unknown }).label === "string" &&
            typeof (i as { href?: unknown }).href === "string",
        )
        .map((i) => ({ label: i.label, href: i.href })),
    });
  }
  return out;
}

export function announcementOf(
  value: unknown,
): { id: string; content: string; closeable: boolean } | null {
  if (typeof value !== "object" || value === null) return null;
  const bar = value as Record<string, unknown>;
  if (typeof bar.content !== "string" || bar.content.trim() === "") return null;
  return {
    id: typeof bar.id === "string" ? bar.id : "announcement",
    // Escaped, not trusted. This is the one string on the page that a settings
    // screen puts directly into the markup, and it sits above every page on
    // the site.
    content: escapeHtml(bar.content),
    closeable: bar.closeable !== false,
  };
}

export function chromeOf(row: SiteRow): SiteChrome {
  return {
    title: row.title,
    tagline: row.tagline,
    logoUrl: row.logoUrl,
    faviconUrl: row.faviconUrl,
    basePath: row.basePath || "/docs",
    navbar: navItems(row.navbar),
    footer: footerColumns(row.footer),
    footerCopyright: row.footerCopyright,
    footerStyle: row.footerStyle,
    announcement: announcementOf(row.announcement),
    defaultColorMode: row.defaultColorMode,
    colorModeSwitch: row.colorModeSwitch,
    respectPrefersColorScheme: row.respectPrefersColorScheme,
    primaryColor: row.primaryColor,
    fontFamily: row.fontFamily,
    sidebarHideable: row.sidebarHideable,
    sidebarAutoCollapse: row.sidebarAutoCollapse,
    showBreadcrumbs: row.showBreadcrumbs,
    showLastUpdated: row.showLastUpdated,
    editUrlTemplate: row.editUrlTemplate,
    indexable: row.indexable,
  };
}

/** The message a reader sees on a version that is not the current one. */
/**
 * What the "you are reading old documentation" banner points at.
 *
 * The version being written, which is what a reader sent away from an
 * unmaintained page wants — and not necessarily the one served when no version
 * is named. Those differ whenever a project holds its default at a supported
 * release while writing the next major, and this used to read `isDefault`, so
 * that project's banner sent everybody reading old pages back to the release
 * rather than forward to what is being written.
 *
 * Falls back to the default, which is what every site that has never set the
 * flag already had, so nothing changes for them.
 */
export function currentVersion<
  T extends { isCurrent: boolean; isDefault: boolean },
>(versions: T[]): T | undefined {
  return (
    versions.find((v) => v.isCurrent) ??
    versions.find((v) => v.isDefault) ??
    versions[0]
  );
}

export function bannerFor(
  banner: string,
  currentLabel: string,
  currentHref: string,
): { kind: string; message: string } | null {
  if (banner === "unreleased") {
    return {
      kind: "unreleased",
      message: `This is documentation for a version that has not been released. For the current version, see <a href="${currentHref}">${escapeHtml(currentLabel)}</a>.`,
    };
  }
  if (banner === "unmaintained") {
    return {
      kind: "unmaintained",
      message: `This is documentation for an old version that is no longer maintained. For the current version, see <a href="${currentHref}">${escapeHtml(currentLabel)}</a>.`,
    };
  }
  return null;
}

export interface Resolved {
  site: SiteRow;
  versions: (typeof docVersions.$inferSelect)[];
  version: typeof docVersions.$inferSelect;
  locales: (typeof docLocales.$inferSelect)[];
  locale: string;
}

/** The site for a request, by hostname if it has one, else the only one there is. */
export async function siteFor(
  organizationId: string,
  hostname: string | null,
): Promise<SiteRow | undefined> {
  const [row] = await db
    .select()
    .from(docSites)
    .where(
      hostname
        ? and(
            eq(docSites.organizationId, organizationId),
            or(
              eq(docSites.hostname, hostname),
              sql`${docSites.hostname} is null`,
            ),
          )
        : eq(docSites.organizationId, organizationId),
    )
    // A site that names this hostname beats the catch-all, so an instance can
    // serve one documentation site on its own address and another on a name of
    // its own without either shadowing the other.
    .orderBy(sql`${docSites.hostname} is null`)
    .limit(1);
  return row as SiteRow | undefined;
}

export async function resolve(
  site: SiteRow,
  versionSlug: string | null,
  wantedLocale: string | null,
): Promise<Resolved | undefined> {
  const versions = await db
    .select()
    .from(docVersions)
    .where(eq(docVersions.siteId, site.id))
    .orderBy(asc(docVersions.position));
  if (versions.length === 0) return undefined;

  const version =
    (versionSlug
      ? versions.find((v) => v.slug === versionSlug)
      : versions.find((v) => v.isDefault)) ??
    versions.find((v) => v.isDefault) ??
    versions[0];
  if (!version) return undefined;

  const locales = await db
    .select()
    .from(docLocales)
    .where(eq(docLocales.siteId, site.id))
    .orderBy(asc(docLocales.position));

  const fallback =
    locales.find((l) => l.isDefault)?.code ?? locales[0]?.code ?? "en";
  const locale =
    wantedLocale && locales.some((l) => l.code === wantedLocale)
      ? wantedLocale
      : fallback;

  return { site, versions, version, locales, locale };
}

/** Everything the sidebar and the neighbours need, for one version and locale. */
export async function contentsOf(
  resolved: Resolved,
  includeDrafts: boolean,
): Promise<{ categories: CategoryRow[]; pages: PageRow[] }> {
  const where = and(
    eq(docPages.versionId, resolved.version.id),
    eq(docPages.locale, resolved.locale),
  );
  const pages = (await db
    .select({
      id: docPages.id,
      slug: docPages.slug,
      title: docPages.title,
      sidebarLabel: docPages.sidebarLabel,
      description: docPages.description,
      categoryId: docPages.categoryId,
      position: docPages.position,
      draft: docPages.draft,
      unlisted: docPages.unlisted,
    })
    .from(docPages)
    .where(where)) as PageRow[];

  const categories = (await db
    .select({
      id: docCategories.id,
      label: docCategories.label,
      slug: docCategories.slug,
      parentId: docCategories.parentId,
      position: docCategories.position,
      collapsed: docCategories.collapsed,
      collapsible: docCategories.collapsible,
      linkType: docCategories.linkType,
      linkPageId: docCategories.linkPageId,
      description: docCategories.description,
    })
    .from(docCategories)
    .where(
      and(
        eq(docCategories.versionId, resolved.version.id),
        eq(docCategories.locale, resolved.locale),
      ),
    )) as CategoryRow[];

  return {
    categories,
    // Drafts are dropped here rather than in the sidebar builder, so that
    // nothing downstream — search, the tags index, a generated index — can
    // accidentally include one by taking a different path to the same rows.
    pages: includeDrafts ? pages : pages.filter((p) => !p.draft),
  };
}

/** The whole HTML page for one address. Undefined when there is nothing there. */
export async function renderPage(
  resolved: Resolved,
  slug: string,
  options: { includeDrafts?: boolean; origin?: string | null } = {},
): Promise<string | undefined> {
  const includeDrafts = options.includeDrafts === true;
  const { categories, pages } = await contentsOf(resolved, includeDrafts);

  const [row] = await db
    .select()
    .from(docPages)
    .where(
      and(
        eq(docPages.versionId, resolved.version.id),
        eq(docPages.locale, resolved.locale),
        eq(docPages.slug, slug),
      ),
    )
    .limit(1);
  if (!row) return undefined;
  if (row.draft && !includeDrafts) return undefined;

  const tree = buildSidebar(categories, pages, { includeDrafts });
  const order = flatten(tree, pages);
  const chrome = chromeOf(resolved.site);
  // Cross-links in the body are written from the root of the documentation, so
  // they need the path this site is published at putting back in front of them.
  const body = render(row.body, chrome.basePath);
  const prefix = resolved.version.slug;
  const current = currentVersion(resolved.versions);

  return page({
    site: chrome,
    title: row.title,
    description: row.description,
    /*
     * Where this page lives, said once.
     *
     * The theme has rendered a canonical link and an `og:url` from this since it
     * was written, and all four callers passed `null` — so no page ever carried
     * either. It matters here more than on most sites: every page answers at two
     * addresses, with and without the base path (`/modules/projects` and
     * `/docs/modules/projects` both return 200), and without a canonical a
     * search engine picks one and may pick the one robots.txt disallows.
     *
     * Built from the same expression the sitemap uses, through the same
     * `requestOrigin`, because a canonical and a sitemap entry are the same
     * claim about the same page and two spellings of it would eventually
     * disagree.
     */
    canonical: options.origin
      ? `${options.origin}${url(chrome.basePath, prefix, slug)}`
      : null,
    image: row.image,
    keywords: row.keywords,
    sidebar: tree,
    currentSlug: slug,
    versionPrefix: prefix,
    versions: resolved.versions.map((v) => ({
      label: v.label,
      slug: v.slug,
      isActive: v.id === resolved.version.id,
    })),
    locales: resolved.locales.map((l) => ({
      code: l.code,
      label: l.label,
      direction: l.direction === "rtl" ? "rtl" : "ltr",
      isActive: l.code === resolved.locale,
    })),
    banner:
      current && current.id !== resolved.version.id
        ? bannerFor(
            resolved.version.banner,
            current.label,
            url(chrome.basePath, current.slug),
          )
        : null,
    breadcrumbs: breadcrumbs(tree, slug),
    body: body.html,
    toc: body.toc,
    tocRange: [row.tocMinHeading, row.tocMaxHeading],
    hideToc: row.hideTableOfContents,
    tags: row.tags,
    lastUpdated: { at: row.lastUpdatedAt, by: row.lastUpdatedBy },
    editUrl: chrome.editUrlTemplate
      ? chrome.editUrlTemplate.replace("{path}", encodeURIComponent(slug))
      : null,
    pagination: neighbours(order, slug),
    needs: { usesMath: body.usesMath, usesMermaid: body.usesMermaid },
    searchEndpoint: url(chrome.basePath, "_search"),
  });
}

/**
 * Search.
 *
 * Postgres does it. A documentation site is a few hundred pages and the
 * alternative — shipping an index to the browser, which is what a static site
 * has to do — means every reader downloads every word of the site before they
 * can look anything up. websearch_to_tsquery takes what a person actually
 * types, including quoted phrases and a leading minus, without any of it
 * being able to become SQL.
 */
export async function search(
  resolved: Resolved,
  query: string,
  limit = 8,
): Promise<{ title: string; href: string; excerpt: string }[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  /*
   * The vector Postgres already keeps, not one built here.
   *
   * This expression used to be written inline and appeared three times in the
   * statement below — in the WHERE, in the ORDER BY and in the selected rank —
   * so `to_tsvector` ran over every published page's whole body three times
   * per search, on a route anybody on a published site can reach. It is a
   * stored generated column with a GIN index now: the filter is an index
   * lookup and the vector is computed when somebody saves a page.
   *
   * The weights are unchanged, so the ranking is the same ranking.
   */
  const document = docPages.search;
  const match = sql`websearch_to_tsquery('english', ${trimmed})`;

  const rows = await db
    .select({
      title: docPages.title,
      slug: docPages.slug,
      description: docPages.description,
      excerpt: sql<string>`ts_headline('english', ${docPages.body}, ${match},
        'MaxWords=18, MinWords=8, ShortWord=3, MaxFragments=1, FragmentDelimiter=" … "')`,
      rank: sql<number>`ts_rank(${document}, ${match})`,
    })
    .from(docPages)
    .where(
      and(
        eq(docPages.versionId, resolved.version.id),
        eq(docPages.locale, resolved.locale),
        // Drafts and unlisted pages are not findable. Unlisted means "reachable
        // by its address and not advertised", and a search box is advertising.
        eq(docPages.draft, false),
        eq(docPages.unlisted, false),
        sql`${document} @@ ${match}`,
      ),
    )
    .orderBy(sql`ts_rank(${document}, ${match}) desc`)
    .limit(limit);

  const base = chromeOf(resolved.site).basePath;
  return rows.map((row) => ({
    title: row.title,
    href: url(base, resolved.version.slug, row.slug),
    // ts_headline marks matches with tags; the client sets this as text, so
    // they are stripped here rather than shown as literal angle brackets.
    excerpt: (row.excerpt ?? row.description ?? "").replace(/<\/?b>/g, ""),
  }));
}

/**
 * Whether any site on this instance has moved off `/docs`.
 *
 * The public routes that find a moved site match one unknown segment and
 * everything under it, which means they are reached by every request no earlier
 * route matched — on an ordinary instance, every page of the application, because
 * the SPA's own shell is registered after the modules. Two queries per page load
 * to discover that nothing has moved is a cost nobody asked for.
 *
 * So the answer is remembered until something writes a base path, rather than for
 * a few seconds: `forgetBasePaths` is called where the setting is saved, so a site
 * that moves is served at its new address on the very next request. A time-based
 * cache would have been three lines shorter and wrong for five seconds, which is
 * long enough for the person who just pressed Save to see the old behaviour and
 * conclude it does not work.
 */
let anyMoved: boolean | null = null;

export function forgetBasePaths(): void {
  anyMoved = null;
}

export async function someSiteHasMoved(): Promise<boolean> {
  if (anyMoved !== null) return anyMoved;
  const rows = await db.select({ basePath: docSites.basePath }).from(docSites);
  anyMoved = rows.some((row) => (row.basePath ?? "/docs") !== "/docs");
  return anyMoved;
}

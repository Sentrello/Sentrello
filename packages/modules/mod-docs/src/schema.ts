import { organizations } from "@sentrello/db";
import type { SQL } from "@sentrello/db/orm";
// Core's re-export, not drizzle-orm directly. Two copies of the ORM means two
// incompatible sets of column types, and a schema built with one cannot be
// queried by a `db` built with the other — which typechecks as several hundred
// lines about protected properties and says nothing about the actual cause.
import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgSchema,
  sql,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "@sentrello/db/orm";

/**
 * `tsvector`, which Postgres has and Drizzle does not name.
 *
 * Only ever written by Postgres — the column below is generated — so the
 * TypeScript side never reads or sets it and the shape of the data does not
 * matter here.
 */
const tsVector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

/**
 * This module's own tables, in their own Postgres schema.
 *
 * They lived in `public` until 24 September 2026, mixed in with core's
 * invoices and contacts. That is fine until somebody wants the module gone:
 * uninstalling is `DROP SCHEMA docs CASCADE` and the module's own migrations
 * table, one statement against a boundary Postgres enforces — where a
 * hand-kept list of table names is a list that goes stale the first time
 * anybody adds one and forgets.
 *
 * `0003_move_to_schema.sql` moves them. It is additive: a fresh install
 * creates them in `public` and moves them in the same boot, on empty tables.
 */
export const docsSchema = pgSchema("docs");
const pgTable = docsSchema.table;

/**
 * A documentation site.
 *
 * One per organization, holding everything that is true of the whole site
 * rather than of one page: what it is called, what the navbar and footer say,
 * which colours it uses. Rows, not a config file in a repository, because the
 * person who wants to change the footer is rarely the person with a checkout.
 */
export const docSites = pgTable(
  "doc_sites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),

    title: text("title").notNull(),
    tagline: text("tagline"),
    /** Shown in the navbar beside the title. A stored file, or an absolute URL. */
    logoUrl: text("logo_url"),
    faviconUrl: text("favicon_url"),

    /**
     * The hostname this site answers on, e.g. docs.example.com.
     *
     * Null means it is served under the instance's own address at /docs. A
     * hostname here is matched against the request's Host header, which is what
     * lets one instance serve its application and its documentation on two
     * different names without either knowing about the other.
     */
    hostname: text("hostname"),
    /** Where the site sits when it has no hostname of its own. */
    basePath: text("base_path").notNull().default("/docs"),

    /**
     * Navbar and footer, as ordered lists of links.
     *
     * JSON rather than tables: these are edited as a whole, read as a whole, and
     * never queried across. A table of navbar items would buy joins nobody makes.
     */
    navbar: jsonb("navbar").notNull().default([]),
    footer: jsonb("footer").notNull().default([]),
    footerCopyright: text("footer_copyright"),
    /** "dark" or "light": the footer's two looks, so it can match the site's colours. */
    footerStyle: text("footer_style").notNull().default("dark"),

    /** The banner above the navbar. Null when there is nothing to announce. */
    announcement: jsonb("announcement"),

    /** light | dark — which one a visitor gets before they choose. */
    defaultColorMode: text("default_color_mode").notNull().default("light"),
    /** Whether the visitor may switch at all. */
    colorModeSwitch: boolean("color_mode_switch").notNull().default(true),
    /** Whether the operating system's preference wins over defaultColorMode. */
    respectPrefersColorScheme: boolean("respect_prefers_color_scheme")
      .notNull()
      .default(true),

    /** The accent colour the whole theme is built from. */
    primaryColor: text("primary_color").notNull().default("#2e8555"),
    /**
     * A font-family list, e.g. `Georgia, serif`. Null keeps the default system
     * stack. Never a URL: a self-hosted product that argues the data stays on
     * the machine cannot then have every page fetch a typeface from someone
     * else's server, so this only ever names a font the reader's own device
     * may already have.
     */
    fontFamily: text("font_family"),

    /**
     * Sidebar behaviour: whether a reader can hide the sidebar, and whether
     * opening one section closes its siblings, for a sidebar long enough that
     * two open sections push the third off the screen.
     */
    sidebarHideable: boolean("sidebar_hideable").notNull().default(false),
    sidebarAutoCollapse: boolean("sidebar_auto_collapse")
      .notNull()
      .default(false),
    showBreadcrumbs: boolean("show_breadcrumbs").notNull().default(true),
    showLastUpdated: boolean("show_last_updated").notNull().default(true),

    /**
     * Where "edit this page" points, with {path} replaced by the page's own path.
     * Null hides the link, which is the right default for a site whose pages are
     * edited in this application rather than in a repository.
     */
    editUrlTemplate: text("edit_url_template"),

    /** Whether search engines may index it. A staging site says no. */
    indexable: boolean("indexable").notNull().default(true),

    // --- where the content comes from --------------------------------------
    //
    // A customer's own repository, connected from this module's settings
    // screen: authorise, choose the repository and branch, test it, then sync.
    // The same shape as connecting a payment processor — nobody edits a file
    // on a server to make it work.

    /** owner/repo. Null until somebody connects one. */
    repository: text("repository"),
    repositoryBranch: text("repository_branch").notNull().default("main"),
    /** Directory within the repository, e.g. "docs". Empty means the root. */
    repositoryPath: text("repository_path").notNull().default("docs"),

    /**
     * The access token, for a private repository.
     *
     * Held here because this is where the connection lives, and read only by
     * the sync. It is never returned by any route: the settings screen is told
     * whether a token is set, never what it is — the same rule the payment
     * processor connections follow.
     */
    repositoryToken: text("repository_token"),

    /** What happened last time, for the settings screen to show. */
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastSyncStatus: text("last_sync_status"),
    lastSyncMessage: text("last_sync_message"),
    /** Anything the last sync could not use, so it can be shown and fixed. */
    lastSyncProblems: jsonb("last_sync_problems").notNull().default([]),

    /** Pull automatically, or only when somebody asks. */
    autoSync: boolean("auto_sync").notNull().default(true),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [uniqueIndex("doc_sites_org_idx").on(t.organizationId)],
);

/**
 * A version of the documentation — 1.0, 2.0, "next".
 *
 * Every page belongs to exactly one. A site that never versions anything still
 * has one row here, which keeps the read path identical whether versioning is
 * being used or not.
 */
export const docVersions = pgTable(
  "doc_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull(),

    /** What the version dropdown shows, e.g. "2.0.0" or "Next". */
    label: text("label").notNull(),
    /** What appears in the URL. Empty for the version served at the root. */
    slug: text("slug").notNull(),

    /*
     * Where in the repository this version's pages live, and on which branch.
     *
     * Both null means the site's own path and branch, which is what a site
     * with one version has always used. Added 2026-09-28, because until then
     * every sync wrote into the default version — so a second version could
     * be created, would appear in the dropdown, and could never be filled by
     * anything. A shelf with no door.
     *
     * A folder rather than only a branch, because both conventions are real:
     * some projects keep `docs/v1` and `docs/v2` side by side on one branch,
     * others tag a release branch and keep one `docs/`.
     */
    repositoryPath: text("repository_path"),
    repositoryBranch: text("repository_branch"),

    /**
     * none | unreleased | unmaintained.
     *
     * The banner is the whole reason versioning is worth having: somebody
     * arriving from a search engine on three-year-old documentation needs to be
     * told so before they follow it.
     */
    banner: text("banner").notNull().default("none"),

    /** The one served when no version is named. Exactly one per site. */
    isDefault: boolean("is_default").notNull().default(false),
    /** The one being written now, ahead of every released version. */
    isCurrent: boolean("is_current").notNull().default(false),

    position: integer("position").notNull().default(0),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("doc_versions_slug_idx").on(t.siteId, t.slug),
    index("doc_versions_site_idx").on(t.siteId, t.position),
  ],
);

/**
 * A language the site is published in.
 *
 * Translations are pages like any other, tagged with a locale. The alternative
 * — a translations table beside each page — makes every read a join and every
 * partial translation a special case.
 */
export const docLocales = pgTable(
  "doc_locales",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull(),

    /** BCP 47, e.g. en, fr, pt-BR. */
    code: text("code").notNull(),
    /** What the locale dropdown shows, in that language. */
    label: text("label").notNull(),
    /** ltr | rtl. */
    direction: text("direction").notNull().default("ltr"),
    /**
     * The folder this language's pages come from, under the version's.
     *
     * Null for the language the repository is written in, whose pages sit at
     * the top of it. Same reason as the version's: adding a language used to
     * put a code in a dropdown and nothing behind it.
     */
    repositoryPath: text("repository_path"),
    isDefault: boolean("is_default").notNull().default(false),
    position: integer("position").notNull().default(0),
  },
  (t) => [uniqueIndex("doc_locales_code_idx").on(t.siteId, t.code)],
);

/**
 * A section of the sidebar.
 *
 * Self-referencing, so a category can hold categories. The tree is the data,
 * not something worked out from folders and a sidebars file, which is what lets
 * somebody reorder the sidebar without touching a file.
 */
export const docCategories = pgTable(
  "doc_categories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull(),
    versionId: uuid("version_id").notNull(),
    locale: text("locale").notNull().default("en"),

    label: text("label").notNull(),
    slug: text("slug").notNull(),
    parentId: uuid("parent_id"),
    position: integer("position").notNull().default(0),

    /** Whether it starts closed, and whether it can be closed at all. */
    collapsed: boolean("collapsed").notNull().default(true),
    collapsible: boolean("collapsible").notNull().default(true),

    /**
     * What clicking the category itself does.
     *
     * none — it only opens and closes.
     * doc — it opens a page, named by linkPageId.
     * generated-index — it opens a page this module generates, listing what is
     *   inside. That page is why a category is clickable at all in the
     *   reference, and leaving it out makes every category a dead end.
     */
    linkType: text("link_type").notNull().default("none"),
    linkPageId: uuid("link_page_id"),
    /** Shown on a generated index page, above the list. */
    description: text("description"),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("doc_categories_tree_idx").on(
      t.versionId,
      t.locale,
      t.parentId,
      t.position,
    ),
  ],
);

/** A page. The thing everything else exists to arrange. */
export const docPages = pgTable(
  "doc_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull(),
    versionId: uuid("version_id").notNull(),
    locale: text("locale").notNull().default("en"),

    /** Its address within the version, e.g. "getting-started/install". */
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    /** Shown in the sidebar when it should differ from the title. */
    sidebarLabel: text("sidebar_label"),
    /** The meta description, and the blurb on a generated index page. */
    description: text("description"),

    /** Markdown. Rendered on read — see render.ts for what is and is not run. */
    body: text("body").notNull().default(""),

    categoryId: uuid("category_id"),
    position: integer("position").notNull().default(0),

    /** Not published. Visible to editors, absent from the public site entirely. */
    draft: boolean("draft").notNull().default(false),
    /** Reachable by its address but absent from the sidebar and from search. */
    unlisted: boolean("unlisted").notNull().default(false),

    tags: text("tags").array().notNull().default([]),
    keywords: text("keywords").array().notNull().default([]),
    /** The social card. */
    image: text("image"),

    hideTableOfContents: boolean("hide_table_of_contents")
      .notNull()
      .default(false),
    /** Which heading levels the contents panel shows. */
    tocMinHeading: integer("toc_min_heading").notNull().default(2),
    tocMaxHeading: integer("toc_max_heading").notNull().default(3),

    /** Shown as "Last updated on …" when the site asks for it. */
    lastUpdatedAt: timestamp("last_updated_at", { withTimezone: true }),
    lastUpdatedBy: text("last_updated_by"),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),

    /**
     * What search actually reads, kept by Postgres rather than rebuilt per ask.
     *
     * The search query used to build this expression inline, three times in one
     * statement — once to filter, once to rank, once in the ORDER BY — so every
     * published page of a version had `to_tsvector` run over its whole body on
     * every keystroke a reader typed, on a route anybody can reach. Stored and
     * indexed, the filter is a GIN lookup and the vector is computed when a page
     * is saved.
     *
     * The weights are the search's, unchanged: the title counts most, then the
     * description, then the body. `coalesce` on the description because it is
     * nullable and one NULL in a concatenation makes the whole vector NULL —
     * which is a page that exists and can never be found.
     *
     * `GENERATED ALWAYS AS ... STORED` needs an immutable expression, which
     * `to_tsvector` is only when the configuration is written out as a literal
     * rather than taken from the session. That is why 'english' is spelled here
     * and not `regconfig`.
     */
    search: tsVector("search").generatedAlwaysAs(
      (): SQL => sql`
        setweight(to_tsvector('english', ${docPages.title}), 'A') ||
        setweight(to_tsvector('english', coalesce(${docPages.description}, '')), 'B') ||
        setweight(to_tsvector('english', ${docPages.body}), 'C')`,
    ),
  },
  (t) => [
    // One address per page, per version, per language. Without this a second
    // page can claim a URL that already answers, and which one a reader gets
    // depends on row order.
    uniqueIndex("doc_pages_slug_idx").on(t.versionId, t.locale, t.slug),
    index("doc_pages_search_idx").using("gin", t.search),
    index("doc_pages_sidebar_idx").on(
      t.versionId,
      t.locale,
      t.categoryId,
      t.position,
    ),
    index("doc_pages_org_idx").on(t.organizationId),
  ],
);

/**
 * `bytea`, which Drizzle does not name either.
 *
 * Handed back as a Buffer by the driver and served as it is.
 */
const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
  toDriver(value) {
    return Buffer.from(value);
  },
});

/**
 * A picture a synced page references, as this module re-encoded it.
 *
 * In the database rather than on disk because a page and its pictures are
 * written in one transaction and backed up in one dump: a restore that brings
 * back the pages and not the screenshots is a site full of broken images.
 * Addressed by the hash of the stored bytes, so the same picture used by
 * forty pages is one row per version and language, and a changed one is a new
 * address the browser has never cached.
 *
 * One row per version and language rather than per site, so a sync can clear
 * out what its own pages stopped using without reaching into another
 * version's.
 */
export const docImages = pgTable(
  "doc_images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull(),
    versionId: uuid("version_id")
      .notNull()
      .references(() => docVersions.id, { onDelete: "cascade" }),
    locale: text("locale").notNull().default("en"),
    /** SHA-256 of `bytes`, in hex. */
    hash: text("hash").notNull(),
    /** WebP, as the platform's image pipeline wrote it. */
    bytes: bytea("bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("doc_images_hash_idx").on(t.versionId, t.locale, t.hash),
    index("doc_images_serve_idx").on(t.siteId, t.hash),
    index("doc_images_org_idx").on(t.organizationId),
  ],
);

import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, sql } from "@sentrello/db";
import {
  asChoice,
  asFlag,
  asList,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { refuseUnwritable } from "./helpers";
import {
  docImages,
  docLocales,
  docPages,
  docSites,
  docVersions,
} from "./schema";
import { forgetBasePaths } from "./site";
import type { FooterColumn, NavItem } from "./theme";

/**
 * Everything about a documentation site that is not its content.
 *
 * The content comes from a repository. What it looks like, which versions
 * exist and which languages it is published in are the business's, and until
 * now the only way to set any of them was to edit the database — which is not
 * something a customer can do, and not something we should be asking of one.
 *
 * The rules enforced here are the ones that would otherwise produce a site
 * that cannot be read: exactly one default version, exactly one default
 * language, and neither able to reach zero.
 */

/** Reads the caller's site, or nothing if they have not made one. */
async function siteOf(organizationId: string) {
  const [site] = await db
    .select()
    .from(docSites)
    .where(eq(docSites.organizationId, organizationId))
    .limit(1);
  return site;
}

// Text or a 400 naming it: `{}` for a title kept the old one and said saved.
const text = (value: unknown, field: string, fallback: string): string =>
  asTextOrNothing(value, field)?.trim() || fallback;

/**
 * One the screen says "left empty" about, read as a patch.
 *
 * Absent keeps what is stored; empty or null clears it, which is what the hint
 * under every one of these boxes promises. An emptied box used to be read as
 * "keep the old one", so the save answered 200 and the logo came straight back.
 */
const optional = (
  value: unknown,
  field: string,
  stored: string | null,
): string | null =>
  value === undefined ? stored : asTextOrNothing(value, field)?.trim() || null;

/** A value the site cannot use, refused by name rather than quietly kept. */
function refuse(field: string, says: string): never {
  throw new RequestFieldError(field, says);
}

/**
 * One entry of a request list as an object, or a refusal naming where it sat.
 * The site drops what isn't the right shape when it renders, which is right
 * for a stored row and wrong for a save: the caller was told 200 and the
 * entry quietly never showed.
 */
function entryAt(raw: unknown, at: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RequestFieldError(at, `${at} has to be an object`);
  }
  return raw as Record<string, unknown>;
}

/** Text the site can't render an entry without: absent is refused, not "". */
function textAt(value: unknown, at: string): string {
  if (value === undefined || value === null) refuse(at, `${at} is required`);
  return asText(value, at);
}

function navFrom(value: unknown, field: string): NavItem[] {
  return asList(value, field).map((raw, i) => {
    const at = `${field}[${i}]`;
    const item = entryAt(raw, at);
    const position = asTextOrNothing(item.position, `${at}.position`);
    const items =
      item.items === undefined || item.items === null
        ? []
        : navFrom(item.items, `${at}.items`);
    return {
      label: textAt(item.label, `${at}.label`),
      href: asTextOrNothing(item.href, `${at}.href`) ?? "#",
      ...(position ? { position } : {}),
      ...(items.length ? { items } : {}),
    };
  });
}

function footerFrom(value: unknown, field: string): FooterColumn[] {
  return asList(value, field).map((raw, i) => {
    const at = `${field}[${i}]`;
    const column = entryAt(raw, at);
    return {
      title: textAt(column.title, `${at}.title`),
      items: (column.items === undefined || column.items === null
        ? []
        : asList(column.items, `${at}.items`)
      ).map((rawLink, j) => {
        const link = entryAt(rawLink, `${at}.items[${j}]`);
        return {
          label: textAt(link.label, `${at}.items[${j}].label`),
          href: textAt(link.href, `${at}.items[${j}].href`),
        };
      }),
    };
  });
}

/**
 * The first site, made by the act of naming it.
 *
 * **Nothing used to create one.** This module's site route refused without a
 * row, so did the repository connection, and the sync refused because no
 * repository could be connected — while the screen's empty state said *Connect
 * a repository on the Settings page and sync once*, which is the door that
 * refuses. No migration inserted a row and no seed did either, so a business
 * that turned this module on had every screen in it and no way to begin.
 *
 * It went unseen because every test in this package writes that row by hand in
 * its `beforeAll`. A fixture that builds what the product cannot is a fixture
 * that hides the gap.
 *
 * **Three rows, not one.** `sourcesFor` pairs every version with every locale,
 * so a site with neither can hold no page — a site that exists and can never be
 * filled is the same dead end one step further in. The default version takes an
 * empty slug, which puts its pages at the site root rather than under a version
 * name nobody chose.
 *
 * **Not indexable.** A site that invites crawlers the moment it is named is one
 * published by accident, and an indexed page is the thing a business cannot
 * take back.
 *
 * In one transaction, because a site without its default version is the state
 * that reads as working and holds nothing.
 */
export async function ensureSite(organizationId: string, title: string) {
  const existing = await siteOf(organizationId);
  if (existing) return existing;

  return await db.transaction(async (tx) => {
    const [site] = await tx
      .insert(docSites)
      .values({ organizationId, title, basePath: "/docs", indexable: false })
      .returning();
    if (!site) throw new Error("the documentation site was not created");

    await tx.insert(docVersions).values({
      organizationId,
      siteId: site.id,
      label: "Current",
      slug: "",
      isDefault: true,
      isCurrent: true,
    });
    await tx.insert(docLocales).values({
      organizationId,
      siteId: site.id,
      code: "en",
      label: "English",
      isDefault: true,
    });
    return site;
  });
}

/**
 * Paths the site may not sit on, because the application is already there.
 *
 * The site is served by the instance, and the instance answers before the
 * application does — so a site published at the address of a screen takes that
 * screen away. It happened with `/docs`: the Documentation screen 404ed on
 * refresh because the customer's own site had the path, and the screen moved
 * to `/documentation` rather than the site moving off the address readers
 * expect.
 *
 * Which makes `/documentation` the next one somebody would choose, so it is
 * refused here along with the prefixes the instance itself owns. Refused
 * quietly — the previous path is kept — because the alternative is a business
 * publishing its documentation onto a screen and losing both.
 */
const RESERVED = new Set([
  "api",
  "assets",
  "modules",
  "documentation",
  "portal",
  "book",
  "booking",
  "healthz",
  // The other modules' own public prefixes, added when the site started
  // actually being served at this path: a site at `/shop` would take the
  // storefront, and one at `/newsletter` would take the unsubscribe link out of
  // every message a business has ever sent.
  "shop",
  "newsletter",
  "documents",
  "l",
  "p",
  "pos",
  "docs-admin",
  "seo-report",
]);

function shadows(path: string): boolean {
  // The root takes everything. Until the site was served at its own base path
  // this was merely a strange setting; now it would hand the whole instance —
  // every screen, every other module's public page — to the documentation site.
  // A business that wants its docs at the root of an address has a hostname for
  // that, which this module already honours.
  if (path.replace(/\/+/g, "") === "") return true;
  const first = path.replace(/^\/+/, "").split("/")[0] ?? "";
  return RESERVED.has(first.toLowerCase());
}

/**
 * A folder inside a repository, or nothing.
 *
 * Trimmed of its slashes so `/v2/` and `v2` name the same folder, and refused
 * where it tries to climb out: a path with `..` in it reads a part of
 * somebody's repository they did not point at. Refused by name — it used to
 * be stored as nothing with a 200, so the version quietly read the site's own
 * folder instead of the one somebody typed.
 */
function repoFolder(value: unknown): string | null {
  const cleaned = (asTextOrNothing(value, "repositoryPath") ?? "")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  if (!cleaned) return null;
  if (cleaned.split("/").includes("..")) {
    refuse(
      "repositoryPath",
      "repositoryPath is a folder inside the repository, without ..",
    );
  }
  return cleaned;
}

/**
 * Demoting the default, which only promoting another can do.
 *
 * `isDefault: false` was answered 200 and changed nothing: a site needs
 * exactly one default, so the flag only ever moves by being given to another.
 */
function refuseDemotion(body: Record<string, unknown>, what: string): void {
  if (body.isDefault !== undefined && !asFlag(body.isDefault, "isDefault")) {
    refuse(
      "isDefault",
      `isDefault moves by making another ${what} the default`,
    );
  }
}

export function registerManagement(ctx: ModuleContext): void {
  // --- what the site looks like --------------------------------------------

  ctx.app.put(
    "/api/docs/site",
    requireSession(),
    requirePermission({ docs: ["update"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      /*
       * Naming it is how the first one comes into existence. A title is the one
       * thing a site cannot do without, so this is the door that creates it; the
       * connection screen beside it creates one too, because somebody who
       * arrives there first should not be sent back to a screen that refuses.
       */
      // Asked first, so a refused save does not make a site on its way out.
      if (
        body.title !== undefined &&
        !asTextOrNothing(body.title, "title")?.trim()
      ) {
        refuse("title", "a site needs a title");
      }
      const site = await ensureSite(
        organizationId,
        text(body.title, "title", "Documentation"),
      );

      /**
       * The hostname the site answers on.
       *
       * Lower-cased and stripped of a scheme, because somebody pasting
       * `https://docs.example.com/` means the same thing as typing the name and
       * would otherwise match no request at all — the site would simply never
       * appear, with nothing to say why.
       */
      const hostnameAsked = asTextOrNothing(body.hostname, "hostname");
      const hostname =
        hostnameAsked === null
          ? body.hostname === null
            ? null
            : site.hostname
          : hostnameAsked
              .trim()
              .toLowerCase()
              .replace(/^https?:\/\//, "")
              .replace(/\/.*$/, "") || null;
      /*
       * Everything below is asked before anything is written, and a value the
       * site cannot use is a 400 naming it. Each one used to be "refused
       * quietly" — the old value kept and the save answering 200 — so a colour
       * typed as a name, or a path another module owns, looked saved until
       * somebody opened the site.
       */
      const fontFamily = optional(
        body.fontFamily,
        "fontFamily",
        site.fontFamily,
      );
      /*
       * A font-family list, not a URL: this names a typeface the reader's own
       * device may already have rather than fetching one from somewhere else.
       * The character set is narrow on purpose — it is going straight into a
       * stylesheet, and a font name has no business containing the characters
       * that end a CSS declaration.
       */
      if (fontFamily && !/^[A-Za-z0-9 ,'"-]{1,120}$/.test(fontFamily)) {
        refuse(
          "fontFamily",
          "fontFamily is a list of font names: letters, numbers, spaces, commas, quotes and hyphens",
        );
      }
      const editUrlTemplate = optional(
        body.editUrlTemplate,
        "editUrlTemplate",
        site.editUrlTemplate,
      );
      // https only, and `{path}` or it points every page at one place — which
      // reads as broken rather than as unset.
      if (
        editUrlTemplate &&
        !(
          /^https:\/\/\S+$/.test(editUrlTemplate) &&
          editUrlTemplate.includes("{path}")
        )
      ) {
        refuse(
          "editUrlTemplate",
          "editUrlTemplate is an https address with {path} where the page goes",
        );
      }
      const primaryColor =
        body.primaryColor === undefined
          ? site.primaryColor
          : asText(body.primaryColor, "primaryColor").trim();
      if (!/^#[0-9a-fA-F]{3,6}$/.test(primaryColor)) {
        refuse("primaryColor", "primaryColor is a hex colour, like #2e8555");
      }
      /*
       * The path the site lives under. A path, not an address: everything
       * downstream joins it to a slug. A reserved one is refused: see
       * `shadows`.
       */
      let basePath = site.basePath;
      if (body.basePath !== undefined) {
        const given = asText(body.basePath, "basePath").trim();
        if (!given)
          refuse(
            "basePath",
            "basePath is required — a site needs a path, like /docs",
          );
        const path = given.startsWith("/") ? given : `/${given}`;
        basePath =
          path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
        if (shadows(basePath)) {
          refuse(
            "basePath",
            `basePath ${basePath} is where another part of this instance answers — choose another`,
          );
        }
      }
      for (const field of ["navbar", "footer"] as const) {
        if (body[field] !== undefined && !Array.isArray(body[field])) {
          refuse(field, `${field} is a list`);
        }
      }
      if (
        body.announcement !== undefined &&
        body.announcement !== null &&
        (typeof body.announcement !== "object" ||
          Array.isArray(body.announcement))
      ) {
        // Thrown here rather than through `refuse`, so the request-value sweep
        // can see that the write below stores a checked value.
        throw new RequestFieldError(
          "announcement",
          "announcement is an object, or null for none",
        );
      }

      await db
        .update(docSites)
        .set({
          title: text(body.title, "title", site.title),
          tagline: optional(body.tagline, "tagline", site.tagline),
          logoUrl: optional(body.logoUrl, "logoUrl", site.logoUrl),
          faviconUrl: optional(body.faviconUrl, "faviconUrl", site.faviconUrl),
          hostname,
          primaryColor,
          fontFamily,
          defaultColorMode:
            body.defaultColorMode === undefined
              ? site.defaultColorMode
              : asChoice(body.defaultColorMode, "defaultColorMode", [
                  "light",
                  "dark",
                ]),
          colorModeSwitch:
            body.colorModeSwitch !== undefined
              ? asFlag(body.colorModeSwitch, "colorModeSwitch")
              : site.colorModeSwitch,
          respectPrefersColorScheme:
            body.respectPrefersColorScheme !== undefined
              ? asFlag(
                  body.respectPrefersColorScheme,
                  "respectPrefersColorScheme",
                )
              : site.respectPrefersColorScheme,
          sidebarHideable:
            body.sidebarHideable !== undefined
              ? asFlag(body.sidebarHideable, "sidebarHideable")
              : site.sidebarHideable,
          showBreadcrumbs:
            body.showBreadcrumbs !== undefined
              ? asFlag(body.showBreadcrumbs, "showBreadcrumbs")
              : site.showBreadcrumbs,
          showLastUpdated:
            body.showLastUpdated !== undefined
              ? asFlag(body.showLastUpdated, "showLastUpdated")
              : site.showLastUpdated,
          indexable:
            body.indexable !== undefined
              ? asFlag(body.indexable, "indexable")
              : site.indexable,
          footerCopyright: optional(
            body.footerCopyright,
            "footerCopyright",
            site.footerCopyright,
          ),
          footerStyle:
            body.footerStyle === undefined
              ? site.footerStyle
              : asChoice(body.footerStyle, "footerStyle", ["light", "dark"]),
          /*
           * Three the renderer has always read and nothing could write.
           *
           * `editUrlTemplate` is the one that mattered: the "Edit this page"
           * link was built, documented as "off by default", and permanently
           * off, because no route accepted the template it needs.
           */
          basePath,
          editUrlTemplate,
          sidebarAutoCollapse:
            body.sidebarAutoCollapse !== undefined
              ? asFlag(body.sidebarAutoCollapse, "sidebarAutoCollapse")
              : site.sidebarAutoCollapse,
          // Read entry by entry, so a malformed one is refused rather than dropped.
          ...(Array.isArray(body.navbar)
            ? { navbar: navFrom(body.navbar, "navbar") }
            : {}),
          ...(Array.isArray(body.footer)
            ? { footer: footerFrom(body.footer, "footer") }
            : {}),
          ...(body.announcement === undefined
            ? {}
            : { announcement: body.announcement }),
          updatedAt: new Date(),
        })
        .where(eq(docSites.id, site.id));

      /*
       * The public routes remember whether anything has moved off `/docs`,
       * because the pair that finds a moved site is reached by every request no
       * earlier route matched. Forgotten here rather than on a timer, so a site
       * that has just been moved is served at its new address on the next
       * request instead of five seconds later — which is long enough for whoever
       * pressed Save to decide it does not work.
       */
      forgetBasePaths();

      return c.json({ ok: true });
    },
  );

  // --- versions -------------------------------------------------------------

  ctx.app.post(
    "/api/docs/versions",
    requireSession(),
    requirePermission({ docs: ["update"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      const site = await siteOf(organizationId);
      if (!site) return c.json({ error: "no documentation site yet" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const label = text(body.label, "label", "");
      if (!label) return c.json({ error: "a version needs a name" }, 400);

      /**
       * The slug is what appears in the address, and an empty one is the
       * version served at the root. Only one version can have it, so a second
       * empty slug would make two versions answer the same URL.
       */
      const slug = asText(body.slug, "slug")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");

      const [clash] = await db
        .select({ id: docVersions.id })
        .from(docVersions)
        .where(and(eq(docVersions.siteId, site.id), eq(docVersions.slug, slug)))
        .limit(1);
      if (clash) {
        return c.json(
          {
            error: `a version already answers at that address (“${slug || "the root"}”)`,
          },
          409,
        );
      }

      const [made] = await db
        .insert(docVersions)
        .values({
          organizationId,
          siteId: site.id,
          label,
          slug,
          // The same rule as the edit: one it does not know is refused by
          // name rather than stored as no banner.
          banner: asChoice(
            body.banner,
            "banner",
            ["none", "unreleased", "unmaintained"],
            "none",
          ),
          isDefault: false,
          isCurrent: false,
          /*
           * Where this version's pages come from. Null means the site's own
           * folder and branch, which is right for the only version a site
           * has and wrong for the second one — two versions reading the same
           * folder are the same pages under two labels.
           */
          repositoryPath: repoFolder(body.repositoryPath),
          repositoryBranch:
            text(body.repositoryBranch, "repositoryBranch", "") || null,
          position: asWholeNumber(body.position, "position", 0),
        })
        .returning();
      return c.json({ version: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/docs/versions/:id",
    requireSession(),
    requirePermission({ docs: ["update"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [version] = await db
        .select()
        .from(docVersions)
        .where(
          and(
            eq(docVersions.id, id),
            eq(docVersions.organizationId, organizationId),
          ),
        )
        .limit(1);
      if (!version) return c.json({ error: "no such version" }, 404);
      const position = asWholeNumberOrNothing(body.position, "position");
      // Every published address under it is built from the slug, so it is
      // fixed when the version is made; sent here it was answered 200 and
      // kept as it was.
      refuseUnwritable(body, {
        slug: "is fixed when a version is made — add a new version for another address",
      });
      refuseDemotion(body, "version");
      const banner =
        body.banner === undefined
          ? version.banner
          : asChoice(body.banner, "banner", [
              "none",
              "unreleased",
              "unmaintained",
            ]);
      const repositoryPath =
        "repositoryPath" in body ? repoFolder(body.repositoryPath) : undefined;

      return await db.transaction(async (tx) => {
        // Exactly one default, always. Promoting one demotes the rest in the
        // same transaction, because a site with two defaults resolves to
        // whichever row came back first and a site with none serves nothing.
        if (asFlag(body.isDefault, "isDefault", false)) {
          await tx
            .update(docVersions)
            .set({ isDefault: false })
            .where(eq(docVersions.siteId, version.siteId));
        }

        /*
         * And exactly one current, for the same reason.
         *
         * "Current" is what the old-version banner sends readers to, and two
         * of them means whichever row comes back first — which is to say, a
         * banner that points somewhere different depending on the query plan.
         */
        if (asFlag(body.isCurrent, "isCurrent", false)) {
          await tx
            .update(docVersions)
            .set({ isCurrent: false })
            .where(eq(docVersions.siteId, version.siteId));
        }

        await tx
          .update(docVersions)
          .set({
            label: text(body.label, "label", version.label),
            banner,
            ...(asFlag(body.isDefault, "isDefault", false)
              ? { isDefault: true }
              : {}),
            ...(body.isCurrent !== undefined
              ? { isCurrent: asFlag(body.isCurrent, "isCurrent") }
              : {}),
            ...(position !== null ? { position } : {}),
            ...(repositoryPath !== undefined ? { repositoryPath } : {}),
            ...("repositoryBranch" in body
              ? {
                  repositoryBranch:
                    text(body.repositoryBranch, "repositoryBranch", "") || null,
                }
              : {}),
          })
          .where(eq(docVersions.id, id));

        return c.json({ ok: true });
      });
    },
  );

  ctx.app.delete(
    "/api/docs/versions/:id",
    requireSession(),
    requirePermission({ docs: ["delete"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [version] = await db
        .select()
        .from(docVersions)
        .where(
          and(
            eq(docVersions.id, id),
            eq(docVersions.organizationId, organizationId),
          ),
        )
        .limit(1);
      if (!version) return c.json({ error: "no such version" }, 404);

      const others = await db
        .select({ id: docVersions.id })
        .from(docVersions)
        .where(eq(docVersions.siteId, version.siteId));
      if (others.length <= 1) {
        return c.json(
          { error: "this is the only version; a site needs one to publish" },
          400,
        );
      }
      if (version.isDefault) {
        return c.json(
          {
            error: "make another version the default before deleting this one",
          },
          400,
        );
      }

      // The pages go with it. They belong to this version and nothing else can
      // reach them once it is gone; leaving them would be rows nothing reads.
      const removed = await db
        .delete(docPages)
        .where(eq(docPages.versionId, id))
        .returning({ id: docPages.id });
      await db.delete(docVersions).where(eq(docVersions.id, id));

      return c.json({ ok: true, pagesRemoved: removed.length });
    },
  );

  // --- languages ------------------------------------------------------------

  ctx.app.post(
    "/api/docs/locales",
    requireSession(),
    requirePermission({ docs: ["update"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      const site = await siteOf(organizationId);
      if (!site) return c.json({ error: "no documentation site yet" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const code = asText(body.code, "code").trim().toLowerCase();
      // BCP 47 as far as this needs to care: `en`, `pt-br`.
      if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(code)) {
        return c.json(
          { error: "that is not a language code — try en, or pt-br" },
          400,
        );
      }

      const [clash] = await db
        .select({ id: docLocales.id })
        .from(docLocales)
        .where(and(eq(docLocales.siteId, site.id), eq(docLocales.code, code)))
        .limit(1);
      if (clash)
        return c.json({ error: "that language is already published" }, 409);

      const existing = await db
        .select({ id: docLocales.id })
        .from(docLocales)
        .where(eq(docLocales.siteId, site.id));

      const [made] = await db
        .insert(docLocales)
        .values({
          organizationId,
          siteId: site.id,
          code,
          label: text(body.label, "label", code),
          direction: asChoice(
            body.direction,
            "direction",
            ["ltr", "rtl"],
            "ltr",
          ),
          // The first language is the default, whatever it is called: a site
          // with none has no page to serve anybody.
          isDefault: existing.length === 0,
          /*
           * The folder this language's pages sit in, under the version's.
           * Null for the language the repository is written in, whose pages
           * are at the top of it.
           */
          repositoryPath: repoFolder(body.repositoryPath),
          position: asWholeNumber(body.position, "position", 0),
        })
        .returning();
      return c.json({ locale: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/docs/locales/:id",
    requireSession(),
    requirePermission({ docs: ["update"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [locale] = await db
        .select()
        .from(docLocales)
        .where(
          and(
            eq(docLocales.id, id),
            eq(docLocales.organizationId, organizationId),
          ),
        )
        .limit(1);
      if (!locale) return c.json({ error: "no such language" }, 404);
      const position = asWholeNumberOrNothing(body.position, "position");
      // The language's code is its address on the site, fixed when it is
      // added; sent here it was answered 200 and kept as it was.
      refuseUnwritable(body, {
        code: "is fixed when a language is added — add the other language instead",
      });
      refuseDemotion(body, "language");
      const repositoryPath =
        "repositoryPath" in body ? repoFolder(body.repositoryPath) : undefined;

      return await db.transaction(async (tx) => {
        if (asFlag(body.isDefault, "isDefault", false)) {
          await tx
            .update(docLocales)
            .set({ isDefault: false })
            .where(eq(docLocales.siteId, locale.siteId));
        }
        await tx
          .update(docLocales)
          .set({
            label: text(body.label, "label", locale.label),
            direction:
              body.direction === undefined
                ? locale.direction
                : asChoice(body.direction, "direction", ["ltr", "rtl"]),
            ...(asFlag(body.isDefault, "isDefault", false)
              ? { isDefault: true }
              : {}),
            ...(position !== null ? { position } : {}),
            ...(repositoryPath !== undefined ? { repositoryPath } : {}),
          })
          .where(eq(docLocales.id, id));
        return c.json({ ok: true });
      });
    },
  );

  ctx.app.delete(
    "/api/docs/locales/:id",
    requireSession(),
    requirePermission({ docs: ["delete"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [locale] = await db
        .select()
        .from(docLocales)
        .where(
          and(
            eq(docLocales.id, id),
            eq(docLocales.organizationId, organizationId),
          ),
        )
        .limit(1);
      if (!locale) return c.json({ error: "no such language" }, 404);

      const others = await db
        .select({ id: docLocales.id })
        .from(docLocales)
        .where(eq(docLocales.siteId, locale.siteId));
      if (others.length <= 1) {
        return c.json(
          { error: "this is the only language; a site needs one to publish" },
          400,
        );
      }
      if (locale.isDefault) {
        return c.json(
          {
            error: "make another language the default before deleting this one",
          },
          400,
        );
      }

      const removed = await db
        .delete(docPages)
        .where(
          and(
            eq(docPages.siteId, locale.siteId),
            eq(docPages.locale, locale.code),
          ),
        )
        .returning({ id: docPages.id });
      await db
        .delete(docImages)
        .where(
          and(
            eq(docImages.siteId, locale.siteId),
            eq(docImages.locale, locale.code),
          ),
        );
      await db.delete(docLocales).where(eq(docLocales.id, id));

      return c.json({ ok: true, pagesRemoved: removed.length });
    },
  );
}

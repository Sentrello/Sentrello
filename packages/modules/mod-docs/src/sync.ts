import { and, db, eq, inArray, sql } from "@sentrello/db";
import { putAway } from "@sentrello/db/modules";
import type { Connection, SyncedImage } from "./github";
import { fetchRepository } from "./github";
import { type ImportResult, importFiles } from "./import";
import { trimSlashes } from "./render";
import {
  docCategories,
  docImages,
  docLocales,
  docPages,
  docSites,
  docVersions,
} from "./schema";

/**
 * Putting what is in a repository into the database, and taking out what is
 * no longer there.
 *
 * A sync is the whole documentation set, not a patch. Working out a diff
 * against a repository somebody may have rebased is more ways to be wrong than
 * simply describing the desired state and making the database match it.
 *
 * It runs in one transaction. A sync that fails halfway and leaves a site with
 * some of last week's pages and some of this week's is worse than one that
 * fails cleanly, because nothing on the screen would say which is which.
 */

export interface SyncOutcome {
  pages: number;
  categories: number;
  removed: number;
  problems: string[];
}

/**
 * Where one version, in one language, comes from.
 *
 * The site says which repository and, by default, which branch and folder.
 * A version may override both; a language adds a folder under whatever the
 * version resolved to. So `docs` + `v2` + `fr` is `docs/v2/fr`, and a site
 * with one version in one language is `docs`, exactly as before.
 *
 * One function because there are three callers — the button, the schedule and
 * the tests — and three answers to "which folder is this" is how a sync
 * quietly writes the wrong pages into the right version.
 */
export function connectionFor(
  site: {
    repository: string | null;
    repositoryBranch: string;
    repositoryPath: string;
    repositoryToken: string | null;
  },
  version?: { repositoryPath: string | null; repositoryBranch: string | null },
  locale?: { repositoryPath: string | null },
): Connection {
  const parts = [
    version?.repositoryPath ?? site.repositoryPath,
    locale?.repositoryPath,
  ]
    .map((part) => trimSlashes(part ?? ""))
    .filter(Boolean);
  return {
    repository: site.repository ?? "",
    branch: version?.repositoryBranch || site.repositoryBranch,
    path: parts.join("/"),
    token: site.repositoryToken,
  };
}

/**
 * Every version and language pair a site can be filled from.
 *
 * The default pair is always in it, because a site that has never touched
 * either still syncs. The rest are the ones somebody has pointed at a folder:
 * a version or language with no path of its own would read the same files as
 * the default and write them in twice under different labels, which is a
 * duplicate set rather than a translation.
 */
export async function sourcesFor(siteId: string): Promise<
  {
    version: typeof docVersions.$inferSelect;
    locale: typeof docLocales.$inferSelect | null;
  }[]
> {
  const [versions, locales] = await Promise.all([
    db.select().from(docVersions).where(eq(docVersions.siteId, siteId)),
    db.select().from(docLocales).where(eq(docLocales.siteId, siteId)),
  ]);
  const defaultVersion = versions.find((v) => v.isDefault) ?? versions[0];
  if (!defaultVersion) return [];
  const defaultLocale = locales.find((l) => l.isDefault) ?? null;

  const pairs: {
    version: typeof docVersions.$inferSelect;
    locale: typeof docLocales.$inferSelect | null;
  }[] = [{ version: defaultVersion, locale: defaultLocale }];

  for (const version of versions) {
    for (const locale of locales.length > 0 ? locales : [null]) {
      const isDefaultPair =
        version.id === defaultVersion.id && locale?.id === defaultLocale?.id;
      if (isDefaultPair) continue;
      const pointed =
        (version.id === defaultVersion.id || version.repositoryPath) &&
        (locale?.id === defaultLocale?.id || locale?.repositoryPath);
      if (pointed) pairs.push({ version, locale });
    }
  }
  return pairs;
}

export async function syncFromRepository(
  organizationId: string,
  siteId: string,
  versionId: string,
  locale: string,
  connection: Connection,
): Promise<SyncOutcome> {
  const fetched = await fetchRepository(connection);
  const imported = importFiles(fetched.files);
  return await applyImport(
    organizationId,
    siteId,
    versionId,
    locale,
    { ...imported, problems: [...imported.problems, ...fetched.problems] },
    fetched.images,
  );
}

export async function applyImport(
  organizationId: string,
  siteId: string,
  versionId: string,
  locale: string,
  imported: ImportResult,
  /** The pictures the pages point at. What is not here is cleared out. */
  images: SyncedImage[] = [],
): Promise<SyncOutcome> {
  return await db.transaction(async (tx) => {
    // The pictures first, so no page is ever live pointing at one that is not.
    for (const image of images) {
      await tx
        .insert(docImages)
        .values({
          organizationId,
          siteId,
          versionId,
          locale,
          hash: image.hash,
          bytes: image.bytes,
        })
        .onConflictDoNothing();
    }
    const keptHashes = images.map((image) => image.hash);
    await tx
      .delete(docImages)
      .where(
        and(
          eq(docImages.organizationId, organizationId),
          eq(docImages.versionId, versionId),
          eq(docImages.locale, locale),
          keptHashes.length > 0
            ? sql`${docImages.hash} not in ${keptHashes}`
            : sql`true`,
        ),
      );

    // Categories first: a page needs its category's id, and a category needs
    // its parent's.
    const categoryIdByPath = new Map<string, string>();
    // Shallowest first, so a parent always exists before its children.
    const ordered = [...imported.categories].sort(
      (a, b) => a.path.split("/").length - b.path.split("/").length,
    );

    for (const category of ordered) {
      const parentId = category.parentPath
        ? categoryIdByPath.get(category.parentPath)
        : null;

      const [existing] = await tx
        .select({ id: docCategories.id })
        .from(docCategories)
        .where(
          and(
            eq(docCategories.versionId, versionId),
            eq(docCategories.locale, locale),
            eq(docCategories.slug, category.slug),
            parentId
              ? eq(docCategories.parentId, parentId)
              : sql`${docCategories.parentId} is null`,
          ),
        )
        .limit(1);

      const values = {
        organizationId,
        siteId,
        versionId,
        locale,
        label: category.label,
        slug: category.slug,
        parentId: parentId ?? null,
        position: category.position,
        collapsed: category.collapsed,
        collapsible: category.collapsible,
        linkType: category.linkType,
        description: category.description,
      };

      if (existing) {
        // Updated rather than replaced, so its id survives — a category that is
        // deleted and recreated loses whatever pointed at it.
        await tx
          .update(docCategories)
          .set(values)
          .where(eq(docCategories.id, existing.id));
        categoryIdByPath.set(category.path, existing.id);
      } else {
        const [made] = await tx
          .insert(docCategories)
          .values(values)
          .returning();
        if (made) categoryIdByPath.set(category.path, made.id);
      }
    }

    const keptPageIds: string[] = [];
    for (const page of imported.pages) {
      const values = {
        organizationId,
        siteId,
        versionId,
        locale,
        slug: page.slug,
        title: page.title,
        sidebarLabel: page.sidebarLabel,
        description: page.description,
        body: page.body,
        categoryId: page.categoryPath
          ? (categoryIdByPath.get(page.categoryPath) ?? null)
          : null,
        position: page.position,
        draft: page.draft,
        unlisted: page.unlisted,
        tags: page.tags,
        keywords: page.keywords,
        image: page.image,
        hideTableOfContents: page.hideTableOfContents,
        tocMinHeading: page.tocMinHeading,
        tocMaxHeading: page.tocMaxHeading,
        updatedAt: new Date(),
        lastUpdatedAt: new Date(),
      };

      // On the address, which is what the unique index is on and what a reader
      // has bookmarked. A page that moves file but keeps its address stays the
      // same page.
      const [row] = await tx
        .insert(docPages)
        .values(values)
        .onConflictDoUpdate({
          target: [docPages.versionId, docPages.locale, docPages.slug],
          set: values,
        })
        .returning({ id: docPages.id });
      if (row) keptPageIds.push(row.id);
    }

    // Now that the pages have ids, point each category at its own index page.
    // It cannot be done above: a category is written before the page it opens
    // exists.
    for (const category of imported.categories) {
      if (category.linkType !== "doc" || !category.linkSlug) continue;
      const categoryId = categoryIdByPath.get(category.path);
      if (!categoryId) continue;
      const [target] = await tx
        .select({ id: docPages.id })
        .from(docPages)
        .where(
          and(
            eq(docPages.versionId, versionId),
            eq(docPages.locale, locale),
            eq(docPages.slug, category.linkSlug),
          ),
        )
        .limit(1);
      await tx
        .update(docCategories)
        .set({
          linkPageId: target?.id ?? null,
          linkType: target ? "doc" : "none",
        })
        .where(eq(docCategories.id, categoryId));
    }

    // Anything in this version and language that the repository no longer has.
    // Without this, deleting a page from the repository leaves it published
    // forever, which is how a documentation site ends up describing a feature
    // that was removed a year ago.
    const removed = await tx
      .delete(docPages)
      .where(
        and(
          eq(docPages.versionId, versionId),
          eq(docPages.locale, locale),
          keptPageIds.length > 0
            ? sql`${docPages.id} not in ${keptPageIds}`
            : sql`true`,
        ),
      )
      .returning({ id: docPages.id });

    const keptCategoryIds = [...categoryIdByPath.values()];
    await tx
      .delete(docCategories)
      .where(
        and(
          eq(docCategories.versionId, versionId),
          eq(docCategories.locale, locale),
          keptCategoryIds.length > 0
            ? sql`${docCategories.id} not in ${keptCategoryIds}`
            : sql`true`,
        ),
      );

    await tx
      .update(docSites)
      .set({
        lastSyncAt: new Date(),
        lastSyncStatus: "ok",
        lastSyncMessage: `${imported.pages.length} pages, ${imported.categories.length} sections`,
        lastSyncProblems: imported.problems,
        updatedAt: new Date(),
      })
      .where(eq(docSites.id, siteId));

    return {
      pages: imported.pages.length,
      categories: imported.categories.length,
      removed: removed.length,
      problems: imported.problems,
    };
  });
}

/**
 * Every site that asked to be kept up to date.
 *
 * Run on a schedule rather than by a webhook. A webhook is faster and needs
 * the customer's instance to be reachable from the internet on a URL GitHub
 * can be told about — which is exactly what a self-hosted instance behind a
 * company firewall is not. Polling works everywhere, and documentation being
 * an hour stale is not a problem anybody has.
 *
 * A failing site is recorded and skipped, never allowed to stop the others: one
 * customer's expired token must not freeze every other site on the instance.
 */
export async function syncDueSites(): Promise<{
  synced: number;
  failed: number;
}> {
  const sites = await db
    .select()
    .from(docSites)
    .where(
      and(eq(docSites.autoSync, true), sql`${docSites.repository} is not null`),
    );

  let synced = 0;
  let failed = 0;

  for (const site of sites) {
    if (!site.repository) continue;
    // A business that put Docs away is not still having its repository read
    // every hour with the token it gave us.
    if (await putAway(site.organizationId, "docs")) continue;
    try {
      /*
       * Every version and language, not only the default pair.
       *
       * This fetched the default version and the default locale and wrote
       * into those, which meant a second version or a second language could
       * be created, would appear in the reader's dropdown, and would stay
       * empty for ever — the repository had no way to reach it.
       */
      const sources = await sourcesFor(site.id);
      if (sources.length === 0) continue;

      for (const { version, locale } of sources) {
        await syncFromRepository(
          site.organizationId,
          site.id,
          version.id,
          locale?.code ?? "en",
          connectionFor(site, version, locale ?? undefined),
        );
      }
      synced++;
    } catch (err) {
      failed++;
      await db
        .update(docSites)
        .set({
          lastSyncAt: new Date(),
          lastSyncStatus: "failed",
          lastSyncMessage: (err as Error).message,
        })
        .where(eq(docSites.id, site.id));
    }
  }

  return { synced, failed };
}

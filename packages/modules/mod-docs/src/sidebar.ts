/**
 * Turning categories and pages into the tree the sidebar draws, and into the
 * order that decides what "next" means at the foot of a page.
 *
 * Kept away from the database on purpose: every rule here is about arranging
 * rows, and arranging rows is the part that is worth testing without a
 * Postgres running.
 */

export interface CategoryRow {
  id: string;
  label: string;
  slug: string;
  parentId: string | null;
  position: number;
  collapsed: boolean;
  collapsible: boolean;
  linkType: string;
  linkPageId: string | null;
  description: string | null;
}

export interface PageRow {
  id: string;
  slug: string;
  title: string;
  sidebarLabel: string | null;
  description: string | null;
  categoryId: string | null;
  position: number;
  draft: boolean;
  unlisted: boolean;
}

export type SidebarItem =
  | {
      type: "page";
      id: string;
      label: string;
      slug: string;
    }
  | {
      type: "category";
      id: string;
      label: string;
      slug: string;
      collapsed: boolean;
      collapsible: boolean;
      /** Where clicking the category itself goes, if anywhere. */
      href: string | null;
      items: SidebarItem[];
    };

/** A page in reading order — what prev and next at the foot of a page mean. */
export interface FlatEntry {
  slug: string;
  title: string;
}

const labelOf = (page: PageRow): string => page.sidebarLabel ?? page.title;

/**
 * Ordered by position, then by label.
 *
 * The tiebreak matters more than it looks: everything imported at once arrives
 * with the same position, and without a second key the sidebar order comes
 * from whatever order Postgres returned the rows in — which is stable until
 * the day somebody edits a page and it moves.
 */
function byPosition<T extends { position: number }>(
  items: T[],
  label: (item: T) => string,
): T[] {
  return [...items].sort(
    (a, b) => a.position - b.position || label(a).localeCompare(label(b)),
  );
}

/**
 * The sidebar for one version and locale.
 *
 * `includeDrafts` is for the editor's own preview. A draft must never reach
 * the public tree — not greyed out, not at the bottom: absent, because a
 * sidebar entry that 404s is worse than no entry.
 */
export function buildSidebar(
  categories: CategoryRow[],
  pages: PageRow[],
  options: { includeDrafts?: boolean } = {},
): SidebarItem[] {
  const visible = pages.filter(
    (p) => (options.includeDrafts || !p.draft) && !p.unlisted,
  );
  const pageById = new Map(pages.map((p) => [p.id, p]));

  const childCategories = new Map<string | null, CategoryRow[]>();
  for (const category of categories) {
    const key = category.parentId;
    const list = childCategories.get(key) ?? [];
    list.push(category);
    childCategories.set(key, list);
  }

  const childPages = new Map<string | null, PageRow[]>();
  for (const page of visible) {
    const key = page.categoryId;
    const list = childPages.get(key) ?? [];
    list.push(page);
    childPages.set(key, list);
  }

  // A category whose parent has been deleted would otherwise vanish along with
  // everything under it. Treated as top level instead: a misplaced section is
  // recoverable, a section nobody can find is not.
  const known = new Set(categories.map((c) => c.id));
  for (const category of categories) {
    if (category.parentId && !known.has(category.parentId)) {
      const orphans = childCategories.get(null) ?? [];
      orphans.push(category);
      childCategories.set(null, orphans);
    }
  }

  const seen = new Set<string>();

  // The pages that are some category's own heading. A reader sees a section
  // and its index page as one thing; listing both — "Guides" the section
  // beside "Guides" the page — reads as a duplicate whatever level they are on.
  const isCategoryHeading = new Set(
    categories
      .filter((c) => c.linkType === "doc" && c.linkPageId)
      .map((c) => c.linkPageId as string),
  );

  function build(parentId: string | null): SidebarItem[] {
    const cats = childCategories.get(parentId) ?? [];
    const pgs = childPages.get(parentId) ?? [];

    // Interleaved by position, not categories first.
    //
    // Grouping by kind makes position mean nothing across the two: a category
    // at position 1 sat above a page at position 0, so a writer who set the
    // numbers deliberately got an order that ignored them. Where two items
    // want the same position a category goes first, which only decides the
    // cases nobody expressed a preference about.
    const ordered = [
      ...cats.map((c) => ({
        kind: "category" as const,
        row: c,
        label: c.label,
      })),
      ...pgs.map((p) => ({ kind: "page" as const, row: p, label: labelOf(p) })),
    ].sort(
      (a, b) =>
        a.row.position - b.row.position ||
        (a.kind === b.kind ? 0 : a.kind === "category" ? -1 : 1) ||
        a.label.localeCompare(b.label),
    );

    const items: SidebarItem[] = [];
    for (const entry of ordered) {
      if (entry.kind === "page") {
        const page = entry.row;
        if (isCategoryHeading.has(page.id)) continue;
        items.push({
          type: "page",
          id: page.id,
          label: entry.label,
          slug: page.slug,
        });
        continue;
      }

      const category = entry.row;
      // A category that is its own ancestor would recurse forever. It should
      // not be possible to save one, and this is the line that means a bad row
      // cannot take the whole site down.
      if (seen.has(category.id)) continue;
      seen.add(category.id);

      const linked =
        category.linkType === "doc" && category.linkPageId
          ? pageById.get(category.linkPageId)
          : undefined;

      items.push({
        type: "category",
        id: category.id,
        label: category.label,
        slug: category.slug,
        collapsed: category.collapsed,
        collapsible: category.collapsible,
        href:
          category.linkType === "doc" && linked
            ? linked.slug
            : category.linkType === "generated-index"
              ? `category/${category.slug}`
              : null,
        items: build(category.id),
      });
    }
    return items;
  }

  return build(null);
}

/**
 * Reading order, depth first — the order somebody moving through the site with
 * "next" at the foot of each page would take.
 */
export function flatten(items: SidebarItem[], pages: PageRow[]): FlatEntry[] {
  const titleBySlug = new Map(pages.map((p) => [p.slug, labelOf(p)]));
  const out: FlatEntry[] = [];
  const walk = (list: SidebarItem[]): void => {
    for (const item of list) {
      if (item.type === "page") {
        out.push({ slug: item.slug, title: item.label });
      } else {
        // A category page is a stop on the way through, when it is a real page
        // or a generated index. One that only opens and closes is not.
        if (item.href) {
          out.push({
            slug: item.href,
            title: titleBySlug.get(item.href) ?? item.label,
          });
        }
        walk(item.items);
      }
    }
  };
  walk(items);
  return out;
}

/** What the foot of a page offers. */
export function neighbours(
  order: FlatEntry[],
  slug: string,
): { previous: FlatEntry | null; next: FlatEntry | null } {
  const index = order.findIndex((entry) => entry.slug === slug);
  if (index === -1) return { previous: null, next: null };
  return {
    previous: order[index - 1] ?? null,
    next: order[index + 1] ?? null,
  };
}

/** The trail above a page's title. */
export function breadcrumbs(
  items: SidebarItem[],
  slug: string,
): { label: string; href: string | null }[] {
  const trail: { label: string; href: string | null }[] = [];
  const walk = (
    list: SidebarItem[],
    above: { label: string; href: string | null }[],
  ): boolean => {
    for (const item of list) {
      if (item.type === "page") {
        if (item.slug === slug) {
          trail.push(...above, { label: item.label, href: null });
          return true;
        }
        continue;
      }
      const here = [...above, { label: item.label, href: item.href }];
      if (item.href === slug) {
        trail.push(...above, { label: item.label, href: null });
        return true;
      }
      if (walk(item.items, here)) return true;
    }
    return false;
  };
  walk(items, []);
  return trail;
}

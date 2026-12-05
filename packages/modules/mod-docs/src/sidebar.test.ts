import { describe, expect, test } from "bun:test";
import {
  breadcrumbs,
  buildSidebar,
  type CategoryRow,
  flatten,
  neighbours,
  type PageRow,
} from "./sidebar";

const category = (
  over: Partial<CategoryRow> & { id: string; label: string },
): CategoryRow => ({
  slug: over.label.toLowerCase(),
  parentId: null,
  position: 0,
  collapsed: true,
  collapsible: true,
  linkType: "none",
  linkPageId: null,
  description: null,
  ...over,
});

const page = (
  over: Partial<PageRow> & { id: string; title: string },
): PageRow => ({
  slug: over.title.toLowerCase().replace(/\s+/g, "-"),
  sidebarLabel: null,
  description: null,
  categoryId: null,
  position: 0,
  draft: false,
  unlisted: false,
  ...over,
});

describe("what the public tree contains", () => {
  test("a draft is absent, not greyed out", () => {
    // A sidebar entry that 404s is worse than no entry.
    const items = buildSidebar(
      [],
      [
        page({ id: "1", title: "Live" }),
        page({ id: "2", title: "Draft", draft: true }),
      ],
    );
    expect(items.map((i) => i.label)).toEqual(["Live"]);
  });

  test("the editor's preview can see drafts", () => {
    const items = buildSidebar(
      [],
      [
        page({ id: "1", title: "Live" }),
        page({ id: "2", title: "Draft", draft: true }),
      ],
      { includeDrafts: true },
    );
    expect(items.map((i) => i.label)).toEqual(["Draft", "Live"]);
  });

  test("an unlisted page stays out of the sidebar even for editors", () => {
    // Unlisted means reachable by its address and not advertised. That is the
    // whole difference from draft, and it holds in the editor too.
    const items = buildSidebar(
      [],
      [page({ id: "1", title: "Secret", unlisted: true })],
      {
        includeDrafts: true,
      },
    );
    expect(items).toEqual([]);
  });
});

describe("order", () => {
  test("position decides, and the label breaks ties", () => {
    // Everything imported at once arrives at position 0. Without the tiebreak
    // the order is whatever Postgres happened to return.
    const items = buildSidebar(
      [],
      [
        page({ id: "1", title: "Zebra" }),
        page({ id: "2", title: "Apple" }),
        page({ id: "3", title: "First", position: -1 }),
      ],
    );
    expect(items.map((i) => i.label)).toEqual(["First", "Apple", "Zebra"]);
  });

  test("a sidebar label wins over the title, including for sorting", () => {
    const items = buildSidebar(
      [],
      [
        page({ id: "1", title: "Zebra", sidebarLabel: "Aardvark" }),
        page({ id: "2", title: "Apple" }),
      ],
    );
    expect(items.map((i) => i.label)).toEqual(["Aardvark", "Apple"]);
  });

  test("categories and pages interleave by position", () => {
    // Not categories first. Grouping by kind makes position mean nothing
    // across the two, so a writer who numbered them deliberately got an order
    // that ignored the numbers.
    const items = buildSidebar(
      [category({ id: "c", label: "Guides", position: 1 })],
      [
        page({ id: "1", title: "Intro", position: 0 }),
        page({ id: "2", title: "Last", position: 2 }),
      ],
    );
    expect(items.map((i) => i.label)).toEqual(["Intro", "Guides", "Last"]);
  });

  test("at the same position a category goes first", () => {
    // Only decides the cases nobody expressed a preference about.
    const items = buildSidebar(
      [category({ id: "c", label: "Zebra" })],
      [page({ id: "1", title: "Apple" })],
    );
    expect(items.map((i) => i.type)).toEqual(["category", "page"]);
  });
});

describe("nesting", () => {
  test("a category holds its pages and its child categories", () => {
    const items = buildSidebar(
      [
        category({ id: "c1", label: "Guides" }),
        category({ id: "c2", label: "Advanced", parentId: "c1" }),
      ],
      [
        page({ id: "p1", title: "Intro", categoryId: "c1" }),
        page({ id: "p2", title: "Deep", categoryId: "c2" }),
      ],
    );
    const guides = items[0];
    expect(guides?.type).toBe("category");
    if (guides?.type !== "category") throw new Error("expected a category");
    expect(guides.items.map((i) => i.label)).toEqual(["Advanced", "Intro"]);
  });

  test("a category whose parent was deleted moves to the top rather than vanishing", () => {
    // With its children. A misplaced section is recoverable; one nobody can
    // find is not.
    const items = buildSidebar(
      [category({ id: "c", label: "Orphan", parentId: "gone" })],
      [page({ id: "p", title: "Inside", categoryId: "c" })],
    );
    expect(items.map((i) => i.label)).toEqual(["Orphan"]);
  });

  test("a category that is its own ancestor does not hang the site", () => {
    // It should not be possible to save one. This is the line that means a bad
    // row cannot take every page down with it.
    const items = buildSidebar(
      [
        category({ id: "a", label: "A", parentId: "b" }),
        category({ id: "b", label: "B", parentId: "a" }),
      ],
      [],
    );
    expect(Array.isArray(items)).toBe(true);
  });
});

describe("what clicking a category does", () => {
  test("by default, nothing but open and close", () => {
    const items = buildSidebar([category({ id: "c", label: "Guides" })], []);
    expect(items[0]?.type === "category" && items[0].href).toBe(null);
  });

  test("it can open a page", () => {
    const items = buildSidebar(
      [
        category({
          id: "c",
          label: "Guides",
          linkType: "doc",
          linkPageId: "p",
        }),
      ],
      [page({ id: "p", title: "Overview", categoryId: "c" })],
    );
    const first = items[0];
    if (first?.type !== "category") throw new Error("expected a category");
    expect(first.href).toBe("overview");
    // and is not listed inside itself
    expect(first.items).toEqual([]);
  });

  test("it can open an index this module generates", () => {
    const items = buildSidebar(
      [
        category({
          id: "c",
          label: "Guides",
          slug: "guides",
          linkType: "generated-index",
        }),
      ],
      [],
    );
    expect(items[0]?.type === "category" && items[0].href).toBe(
      "category/guides",
    );
  });

  test("a link to a page that no longer exists is no link, not a broken one", () => {
    const items = buildSidebar(
      [
        category({
          id: "c",
          label: "Guides",
          linkType: "doc",
          linkPageId: "gone",
        }),
      ],
      [],
    );
    expect(items[0]?.type === "category" && items[0].href).toBe(null);
  });
});

describe("moving through the site", () => {
  const cats = [
    category({ id: "c", label: "Guides", slug: "guides", position: 1 }),
  ];
  const pages = [
    page({ id: "p1", title: "Intro", position: 0 }),
    page({ id: "p2", title: "One", categoryId: "c", position: 0 }),
    page({ id: "p3", title: "Two", categoryId: "c", position: 1 }),
  ];
  const order = flatten(buildSidebar(cats, pages), pages);

  test("reading order is depth first", () => {
    expect(order.map((e) => e.slug)).toEqual(["intro", "one", "two"]);
  });

  test("previous and next follow it", () => {
    expect(neighbours(order, "one")).toEqual({
      previous: { slug: "intro", title: "Intro" },
      next: { slug: "two", title: "Two" },
    });
  });

  test("the ends have one neighbour each", () => {
    expect(neighbours(order, "intro").previous).toBe(null);
    expect(neighbours(order, "two").next).toBe(null);
  });

  test("a page not in the sidebar has neither", () => {
    // An unlisted page is reachable, and offering it a "next" that belongs to
    // somebody else's sequence would be worse than offering none.
    expect(neighbours(order, "secret")).toEqual({ previous: null, next: null });
  });

  test("a category that opens nothing is not a stop", () => {
    const silent = flatten(
      buildSidebar(
        [category({ id: "c", label: "Guides" })],
        [page({ id: "p", title: "One", categoryId: "c" })],
      ),
      [page({ id: "p", title: "One", categoryId: "c" })],
    );
    expect(silent.map((e) => e.slug)).toEqual(["one"]);
  });
});

describe("breadcrumbs", () => {
  test("the trail runs from the outermost category to the page", () => {
    const cats = [
      category({ id: "c1", label: "Guides" }),
      category({ id: "c2", label: "Advanced", parentId: "c1" }),
    ];
    const pages = [page({ id: "p", title: "Deep", categoryId: "c2" })];
    expect(breadcrumbs(buildSidebar(cats, pages), "deep")).toEqual([
      { label: "Guides", href: null },
      { label: "Advanced", href: null },
      { label: "Deep", href: null },
    ]);
  });

  test("a clickable ancestor keeps its link", () => {
    const cats = [
      category({
        id: "c1",
        label: "Guides",
        slug: "guides",
        linkType: "generated-index",
      }),
    ];
    const pages = [page({ id: "p", title: "Deep", categoryId: "c1" })];
    expect(breadcrumbs(buildSidebar(cats, pages), "deep")).toEqual([
      { label: "Guides", href: "category/guides" },
      { label: "Deep", href: null },
    ]);
  });

  test("a page with no ancestors is a trail of one", () => {
    expect(
      breadcrumbs(
        buildSidebar([], [page({ id: "p", title: "Intro" })]),
        "intro",
      ),
    ).toEqual([{ label: "Intro", href: null }]);
  });
});

describe("a page that is a category's heading is not also an entry", () => {
  test("not at the level below, and not at the level above", () => {
    // A directory's index page sits outside that directory once its address is
    // worked out, so the duplicate turns up as a sibling of the section rather
    // than a child of it. Both have to be caught.
    const items = buildSidebar(
      [
        category({
          id: "c",
          label: "Guides",
          slug: "guides",
          linkType: "doc",
          linkPageId: "p",
        }),
      ],
      [
        page({ id: "p", title: "Guides", slug: "guides" }),
        page({ id: "q", title: "Install", categoryId: "c" }),
      ],
    );
    expect(items).toHaveLength(1);
    const only = items[0];
    if (only?.type !== "category") throw new Error("expected a category");
    expect(only.href).toBe("guides");
    expect(only.items.map((i) => i.label)).toEqual(["Install"]);
  });

  test("it is still a stop in the reading order", () => {
    // A reader moving through with "next" should land on the section's own
    // page before the pages inside it.
    const cats = [
      category({
        id: "c",
        label: "Guides",
        slug: "guides",
        linkType: "doc",
        linkPageId: "p",
      }),
    ];
    const pages = [
      page({ id: "p", title: "Guides", slug: "guides" }),
      page({ id: "q", title: "Install", categoryId: "c" }),
    ];
    const order = flatten(buildSidebar(cats, pages), pages);
    expect(order.map((e) => e.slug)).toEqual(["guides", "install"]);
  });
});

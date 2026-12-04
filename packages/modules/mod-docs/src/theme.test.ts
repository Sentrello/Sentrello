import { describe, expect, test } from "bun:test";
import { render } from "./render";
import { breadcrumbs, buildSidebar, flatten, neighbours } from "./sidebar";
import { url, type PageView, type SiteChrome, page, safeHref } from "./theme";

const site = (over: Partial<SiteChrome> = {}): SiteChrome => ({
  title: "Docs",
  tagline: null,
  logoUrl: null,
  faviconUrl: null,
  basePath: "/docs",
  navbar: [],
  footer: [],
  footerCopyright: null,
  footerStyle: "dark",
  announcement: null,
  defaultColorMode: "light",
  colorModeSwitch: true,
  respectPrefersColorScheme: true,
  primaryColor: "#2e8555",
  fontFamily: null,
  sidebarHideable: false,
  sidebarAutoCollapse: false,
  showBreadcrumbs: true,
  showLastUpdated: true,
  editUrlTemplate: null,
  indexable: true,
  ...over,
});

const cats = [
  {
    id: "c1",
    label: "Getting started",
    slug: "getting-started",
    parentId: null,
    position: 1,
    collapsed: false,
    collapsible: true,
    linkType: "generated-index",
    linkPageId: null,
    description: "Start here.",
  },
];
const pages = [
  {
    id: "p0",
    slug: "intro",
    title: "Introduction",
    sidebarLabel: null,
    description: null,
    categoryId: null,
    position: 0,
    draft: false,
    unlisted: false,
  },
  {
    id: "p1",
    slug: "install",
    title: "Install",
    sidebarLabel: null,
    description: null,
    categoryId: "c1",
    position: 0,
    draft: false,
    unlisted: false,
  },
  {
    id: "p2",
    slug: "configure",
    title: "Configure",
    sidebarLabel: null,
    description: null,
    categoryId: "c1",
    position: 1,
    draft: false,
    unlisted: false,
  },
];
const tree = buildSidebar(cats, pages);
const order = flatten(tree, pages);

function view(over: Partial<PageView> = {}): PageView {
  const body = render("# Install\n\n## Requirements\n\nA server.\n");
  return {
    site: site(),
    title: "Install",
    description: null,
    canonical: null,
    image: null,
    keywords: [],
    sidebar: tree,
    currentSlug: "install",
    versionPrefix: "",
    versions: [{ label: "0.14", slug: "", isActive: true }],
    locales: [
      { code: "en", label: "English", direction: "ltr", isActive: true },
    ],
    banner: null,
    breadcrumbs: breadcrumbs(tree, "install"),
    body: body.html,
    toc: body.toc,
    tocRange: [2, 3],
    hideToc: false,
    tags: [],
    lastUpdated: null,
    editUrl: null,
    pagination: neighbours(order, "install"),
    needs: { usesMath: false, usesMermaid: false },
    searchEndpoint: "/docs/_search",
    ...over,
  };
}

describe("links a reader can be given", () => {
  test("ordinary destinations survive", () => {
    expect(safeHref("https://example.com/a")).toBe("https://example.com/a");
    expect(safeHref("/docs/a")).toBe("/docs/a");
    expect(safeHref("#top")).toBe("#top");
    expect(safeHref("mailto:a@b.c")).toBe("mailto:a@b.c");
  });

  test("a script url becomes a link that goes nowhere", () => {
    // Navbar and footer links are typed into a settings screen, and a settings
    // screen is somewhere a person can be talked into pasting something.
    expect(safeHref("javascript:alert(1)")).toBe("#");
    expect(safeHref("  JavaScript:alert(1)")).toBe("#");
    expect(safeHref("data:text/html,<script>")).toBe("#");
  });

  test("a quote in a destination cannot end the attribute", () => {
    expect(safeHref('/a" onmouseover="x')).not.toContain('"');
  });
});

describe("addresses", () => {
  test("the base path joins without doubling slashes", () => {
    expect(url("/docs", "", "install")).toBe("/docs/install");
    expect(url("/docs/", "/next/", "/a/b/")).toBe("/docs/next/a/b");
    // A long run of slashes that stops short of the end: as a pattern this
    // was a step for every pair of them.
    const started = performance.now();
    const run = "/".repeat(200_000);
    expect(url(`${run}a${run}b${run}`)).toBe(`/a${run}b`);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("the page as a whole", () => {
  test("it is a complete document", () => {
    const html = page(view());
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("</html>");
    // Every tag opened in the shell is closed.
    for (const tag of ["html", "head", "body", "nav", "main", "footer"]) {
      expect(html.split(`<${tag}`).length).toBe(html.split(`</${tag}>`).length);
    }
  });

  test("the theme is settled before the body exists", () => {
    // A page that renders white and then turns dark is the flash every
    // dark-mode implementation is judged by.
    const html = page(view());
    const colorMode = html.indexOf("doc-theme");
    expect(colorMode).toBeGreaterThan(-1);
    expect(colorMode).toBeLessThan(html.indexOf("<body"));
  });

  test("the page being read is marked in the sidebar", () => {
    expect(page(view())).toContain('aria-current="page"');
  });

  test("a category that opens a generated index is a link to it", () => {
    expect(page(view())).toContain("/docs/category/getting-started");
  });

  test("previous and next point at the neighbours", () => {
    const html = page(view());
    expect(html).toContain("/docs/configure");
    expect(html).toContain("Next");
  });
});

describe("what is loaded, and what is not", () => {
  test("nothing is fetched from a third party, ever", () => {
    // A self-hosted product whose argument is that the data stays on the
    // machine cannot have its documentation pages call somebody else's server.
    const html = page(view({ needs: { usesMath: true, usesMermaid: true } }));
    expect(html).not.toContain("//cdn.");
    expect(html).not.toContain("jsdelivr");
    expect(html).not.toContain("unpkg");
    expect(html).not.toContain("googleapis");
  });

  test("maths and diagrams load only on pages that use them", () => {
    const plain = page(view());
    expect(plain).not.toContain("katex.min.js");
    expect(plain).not.toContain("mermaid.min.js");

    const both = page(view({ needs: { usesMath: true, usesMermaid: true } }));
    expect(both).toContain("/docs/_assets/katex.min.js");
    expect(both).toContain("/docs/_assets/mermaid.min.js");
  });
});

describe("what the site owner controls", () => {
  test("a site that says do not index says so to robots", () => {
    expect(page(view({ site: site({ indexable: false }) }))).toContain(
      'name="robots" content="noindex, nofollow"',
    );
    expect(page(view())).not.toContain('name="robots"');
  });

  // These look for the element, not the class name. The stylesheet is inlined
  // in the page, so every class this theme has ever heard of appears in the
  // document whether or not anything uses it — an assertion on the bare name
  // passes for markup that was never rendered.
  test("turning the theme switch off removes it", () => {
    expect(page(view())).toContain('<button class="doc-theme-toggle"');
    expect(
      page(view({ site: site({ colorModeSwitch: false }) })),
    ).not.toContain('<button class="doc-theme-toggle"');
  });

  test("breadcrumbs can be turned off", () => {
    expect(page(view())).toContain('<nav class="doc-breadcrumbs"');
    expect(
      page(view({ site: site({ showBreadcrumbs: false }) })),
    ).not.toContain('<nav class="doc-breadcrumbs"');
  });

  test("a title in the navbar is escaped like anything else", () => {
    const html = page(
      view({ site: site({ title: "<script>alert(1)</script>" }) }),
    );
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  test("a version banner is shown when the version asks for one", () => {
    const html = page(
      view({
        banner: { kind: "unmaintained", message: "This version is old." },
      }),
    );
    expect(html).toContain("doc-version-banner--unmaintained");
    expect(html).toContain("This version is old.");
  });

  test("the version dropdown appears only when there is a choice", () => {
    expect(page(view())).not.toContain('<div class="doc-dropdown"');
    const two = page(
      view({
        versions: [
          { label: "0.14", slug: "", isActive: true },
          { label: "0.13", slug: "0.13", isActive: false },
        ],
      }),
    );
    expect(two).toContain('<div class="doc-dropdown"');
    expect(two).toContain("0.13");
  });
});

/**
 * Which way the page reads.
 *
 * A locale has carried a direction since languages were added, the admin
 * screen accepted `rtl`, and the rendered page never looked: an Arabic or
 * Hebrew site came out left to right, which is unreadable rather than untidy.
 */
describe("writing direction", () => {
  test("a right-to-left language says so on the page", () => {
    const html = page(
      view({
        locales: [
          { code: "en", label: "English", direction: "ltr", isActive: false },
          { code: "ar", label: "العربية", direction: "rtl", isActive: true },
        ],
      }),
    );
    expect(html).toContain('lang="ar"');
    expect(html).toContain('dir="rtl"');
  });

  test("everything else reads the usual way", () => {
    const html = page(view());
    expect(html).toContain('dir="ltr"');
    expect(html).not.toContain('dir="rtl"');
  });
});

/**
 * Looking like the business that publishes it: a logo, a favicon, a link back
 * to their own site through the navbar or footer, and — since none of this is
 * trusted just because it came from a settings screen a business filled in —
 * every one of those values neutralised the moment it turns hostile.
 */
describe("a business's own branding", () => {
  test("an unthemed site renders with nothing extra", () => {
    // The default: no logo, no footer, the stock font. Theming has to be
    // additive — a site that sets nothing still has to look right.
    const html = page(view());
    expect(html).not.toContain("<img");
    expect(html).not.toContain('class="doc-footer-columns"');
    expect(html).not.toContain('rel="icon"');
  });

  test("a logo and a favicon appear when the site sets them", () => {
    const html = page(
      view({
        site: site({
          logoUrl: "https://example.com/logo.svg",
          faviconUrl: "https://example.com/favicon.ico",
        }),
      }),
    );
    expect(html).toContain('<img src="https://example.com/logo.svg"');
    expect(html).toContain(
      '<link rel="icon" href="https://example.com/favicon.ico">',
    );
  });

  test("a logo url that is really a script goes nowhere", () => {
    const html = page(
      view({ site: site({ logoUrl: "javascript:alert(document.cookie)" }) }),
    );
    expect(html).not.toContain("javascript:alert");
    expect(html).toContain('<img src="#"');
  });

  test("a footer link with a tag in it cannot break out of the attribute", () => {
    const html = page(
      view({
        site: site({
          footer: [
            {
              title: "Company",
              items: [
                {
                  label: "<script>alert(1)</script>",
                  href: '"><img src=x onerror=alert(1)>',
                },
              ],
            },
          ],
        }),
      }),
    );
    // Escaped as text, not run as markup — the raw tags never appear unescaped.
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
  });

  test("a footer copyright line with a tag in it is shown as text", () => {
    const html = page(
      view({
        site: site({
          footerCopyright: "© Acme <b>Inc</b>",
        }),
      }),
    );
    expect(html).not.toContain("<b>Inc</b>");
    expect(html).toContain("&lt;b&gt;Inc&lt;/b&gt;");
  });

  test("the tagline stands in for a page's own description when it has none", () => {
    const html = page(
      view({ site: site({ tagline: "The handbook for Acme staff." }) }),
    );
    expect(html).toContain(
      '<meta name="description" content="The handbook for Acme staff.">',
    );
  });

  test("a page's own description always wins over the tagline", () => {
    const html = page(
      view({
        site: site({ tagline: "Site tagline" }),
        description: "This page's own description",
      }),
    );
    expect(html).toContain('content="This page&#39;s own description"');
    expect(html).not.toContain("Site tagline");
  });
});

import type { Rendered, TocEntry } from "./render";
import type { SidebarItem } from "./sidebar";
import { TABS_FALLBACK_CSS, themeCss } from "./theme-css";
import { COLOR_MODE_SCRIPT, THEME_SCRIPT } from "./theme-script";

/**
 * Assembling the page a reader gets.
 *
 * Server rendered, one request, no hydration. The content is rows and there is
 * no build step, so this is where a page becomes HTML — and it means the text
 * is on screen before any script runs, which is what documentation is for.
 */

export interface NavItem {
  label: string;
  href: string;
  /** left | right — which end of the navbar. */
  position?: string;
  /** A dropdown when it has children. */
  items?: NavItem[];
}

export interface FooterColumn {
  title: string;
  items: { label: string; href: string }[];
}

export interface SiteChrome {
  title: string;
  tagline: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  basePath: string;
  navbar: NavItem[];
  footer: FooterColumn[];
  footerCopyright: string | null;
  footerStyle: string;
  announcement: { id: string; content: string; closeable: boolean } | null;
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

export interface VersionChoice {
  label: string;
  slug: string;
  isActive: boolean;
}

export interface LocaleChoice {
  code: string;
  label: string;
  /** Which way the writing runs. Arabic and Hebrew are read right to left. */
  direction: "ltr" | "rtl";
  isActive: boolean;
}

export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/**
 * A destination that is safe to put in an href.
 *
 * Navbar and footer links are typed into a settings screen, and a settings
 * screen is a place somebody can be talked into pasting something. Anything
 * that is not an ordinary link becomes one that goes nowhere.
 */
export function safeHref(href: string): string {
  const trimmed = href.trim();
  if (/^(https?:|mailto:|tel:)/i.test(trimmed)) return escapeHtml(trimmed);
  if (trimmed.startsWith("/") || trimmed.startsWith("#"))
    return escapeHtml(trimmed);
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return "#";
  return escapeHtml(trimmed);
}

/** Joins a site's base path to a page's address without doubling the slash. */
export function url(basePath: string, ...parts: string[]): string {
  const all = [basePath, ...parts]
    .map((p) => p.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  return `/${all.join("/")}`;
}

function navLink(item: NavItem, basePath: string): string {
  if (item.items?.length) {
    return `
      <div class="doc-dropdown" data-open="false">
        <button class="doc-navbar-link" type="button" aria-haspopup="true">
          ${escapeHtml(item.label)} <span aria-hidden="true">▾</span>
        </button>
        <ul class="doc-dropdown-menu">
          ${item.items
            .map(
              (child) =>
                `<li><a href="${safeHref(child.href)}">${escapeHtml(child.label)}</a></li>`,
            )
            .join("")}
        </ul>
      </div>`;
  }
  const external = /^https?:/i.test(item.href.trim());
  return `<a class="doc-navbar-link" href="${safeHref(item.href)}"${
    external ? ' target="_blank" rel="noopener noreferrer"' : ""
  }>${escapeHtml(item.label)}</a>`;
}

function dropdown(
  label: string,
  items: { label: string; href: string; active: boolean }[],
): string {
  if (items.length < 2) return "";
  return `
    <div class="doc-dropdown" data-open="false">
      <button class="doc-navbar-link" type="button" aria-haspopup="true">
        ${escapeHtml(label)} <span aria-hidden="true">▾</span>
      </button>
      <ul class="doc-dropdown-menu">
        ${items
          .map(
            (item) =>
              `<li><a href="${safeHref(item.href)}"${
                item.active ? ' aria-current="true"' : ""
              }>${escapeHtml(item.label)}</a></li>`,
          )
          .join("")}
      </ul>
    </div>`;
}

/** The sidebar tree. Real links throughout, so it works before any script. */
export function renderSidebar(
  items: SidebarItem[],
  currentSlug: string,
  basePath: string,
  versionPrefix: string,
): string {
  const href = (slug: string): string => url(basePath, versionPrefix, slug);

  // A category containing the page being read starts open, however it was
  // saved. A reader who follows a link into a nested section and finds the
  // sidebar showing none of it has lost their place.
  const containsCurrent = (list: SidebarItem[]): boolean =>
    list.some((item) =>
      item.type === "page"
        ? item.slug === currentSlug
        : item.href === currentSlug || containsCurrent(item.items),
    );

  const walk = (list: SidebarItem[]): string =>
    list
      .map((item) => {
        if (item.type === "page") {
          const current = item.slug === currentSlug;
          return `<li class="doc-sidebar-item"><a href="${href(item.slug)}"${
            current ? ' aria-current="page"' : ""
          }>${escapeHtml(item.label)}</a></li>`;
        }
        const open =
          containsCurrent(item.items) ||
          item.href === currentSlug ||
          !item.collapsed;
        const collapsed = item.collapsible && !open;
        const caret = item.collapsible
          ? '<span class="doc-caret" aria-hidden="true">▾</span>'
          : "";
        // A category that opens a page is a link with a separate toggle; one
        // that only opens and closes is a button. A heading that goes nowhere
        // when clicked is a heading people click twice.
        const heading = item.href
          ? `<a href="${href(item.href)}"${
              item.href === currentSlug ? ' aria-current="page"' : ""
            }>${escapeHtml(item.label)}${caret}</a>`
          : `<button type="button" aria-expanded="${open ? "true" : "false"}">${escapeHtml(
              item.label,
            )}${caret}</button>`;
        return `<li class="doc-sidebar-category" data-collapsed="${
          collapsed ? "true" : "false"
        }">${heading}<ul>${walk(item.items)}</ul></li>`;
      })
      .join("");

  return `<ul class="doc-sidebar-menu">${walk(items)}</ul>`;
}

function renderToc(toc: TocEntry[], min: number, max: number): string {
  const shown = toc.filter((entry) => entry.level >= min && entry.level <= max);
  if (shown.length === 0) return "";
  return `
    <nav class="doc-toc" aria-label="On this page">
      <div class="doc-toc-title">On this page</div>
      <ul>
        ${shown
          .map(
            (entry) =>
              `<li class="doc-toc-level-${entry.level}"><a href="#${escapeHtml(
                entry.id,
              )}">${escapeHtml(entry.text)}</a></li>`,
          )
          .join("")}
      </ul>
    </nav>`;
}

export interface PageView {
  site: SiteChrome;
  /** What goes in <title> before the site name. */
  title: string;
  description: string | null;
  /** The address of this page for the canonical link and og:url. */
  canonical: string | null;
  image: string | null;
  keywords: string[];
  /** Empty for pages with no sidebar, like a tags index. */
  sidebar: SidebarItem[];
  currentSlug: string;
  versionPrefix: string;
  versions: VersionChoice[];
  locales: LocaleChoice[];
  banner: { kind: string; message: string } | null;
  breadcrumbs: { label: string; href: string | null }[];
  body: string;
  toc: TocEntry[];
  tocRange: [number, number];
  hideToc: boolean;
  tags: string[];
  lastUpdated: { at: Date | null; by: string | null } | null;
  editUrl: string | null;
  pagination: {
    previous: { slug: string; title: string } | null;
    next: { slug: string; title: string } | null;
  };
  /** Only loaded when the page needs them. */
  needs: Pick<Rendered, "usesMath" | "usesMermaid">;
  /** Where the search box asks. */
  searchEndpoint: string;
}

/**
 * Served from this instance, never from a CDN.
 *
 * A self-hosted product whose argument is that the data stays on the machine
 * cannot have every documentation page make requests to somebody else's
 * server: that is a third party learning who reads what, on a page the
 * business believes it is hosting itself. Behind a company firewall it is
 * worse than a privacy question — the diagrams simply never appear.
 */
const assets = (basePath: string): string => url(basePath, "_assets");

export function page(view: PageView): string {
  const { site } = view;
  const prefix = view.versionPrefix;
  const home = url(site.basePath, prefix);

  const left = site.navbar.filter((item) => item.position !== "right");
  const right = site.navbar.filter((item) => item.position === "right");

  const versionItems = view.versions.map((v) => ({
    label: v.label,
    href: url(site.basePath, v.slug),
    active: v.isActive,
  }));
  const localeItems = view.locales.map((l) => ({
    label: l.label,
    href: `?locale=${encodeURIComponent(l.code)}`,
    active: l.isActive,
  }));
  const activeVersion = view.versions.find((v) => v.isActive);
  // The tagline was always stored and always settable, with a hint on the
  // screen that named this exact use — "what a search result shows" — and
  // nothing ever read it. A page's own description still wins when it has one.
  const description = view.description ?? site.tagline;

  return `<!doctype html>
<html lang="${escapeHtml(view.locales.find((l) => l.isActive)?.code ?? "en")}"
      dir="${view.locales.find((l) => l.isActive)?.direction === "rtl" ? "rtl" : "ltr"}"
      data-default-theme="${escapeHtml(site.defaultColorMode)}"
      data-respect-system="${site.respectPrefersColorScheme ? "true" : "false"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(view.title)}${
    view.title === site.title ? "" : ` | ${escapeHtml(site.title)}`
  }</title>
${description ? `<meta name="description" content="${escapeHtml(description)}">` : ""}
${view.keywords.length ? `<meta name="keywords" content="${escapeHtml(view.keywords.join(", "))}">` : ""}
${site.indexable ? "" : '<meta name="robots" content="noindex, nofollow">'}
${view.canonical ? `<link rel="canonical" href="${safeHref(view.canonical)}">` : ""}
<meta property="og:type" content="article">
<meta property="og:title" content="${escapeHtml(view.title)}">
${description ? `<meta property="og:description" content="${escapeHtml(description)}">` : ""}
${view.canonical ? `<meta property="og:url" content="${safeHref(view.canonical)}">` : ""}
${view.image ? `<meta property="og:image" content="${safeHref(view.image)}">` : ""}
<meta name="twitter:card" content="${view.image ? "summary_large_image" : "summary"}">
${site.faviconUrl ? `<link rel="icon" href="${safeHref(site.faviconUrl)}">` : ""}
${view.needs.usesMath ? `<link rel="stylesheet" href="${assets(site.basePath)}/katex.min.css">` : ""}
<style>${themeCss(site.primaryColor, site.fontFamily)}${TABS_FALLBACK_CSS}</style>
<script>${COLOR_MODE_SCRIPT}</script>
</head>
<body data-auto-collapse="${site.sidebarAutoCollapse ? "true" : "false"}">

${
  site.announcement
    ? `<div class="doc-announcement" data-id="${escapeHtml(site.announcement.id)}" style="position:relative">
        <span>${site.announcement.content}</span>
        ${
          site.announcement.closeable
            ? '<button class="doc-announcement-close" type="button" aria-label="Close">×</button>'
            : ""
        }
      </div>`
    : ""
}

<nav class="doc-navbar">
  <button class="doc-menu-toggle" type="button" aria-label="Open the menu">☰</button>
  <a class="doc-navbar-brand" href="${home}">
    ${site.logoUrl ? `<img src="${safeHref(site.logoUrl)}" alt="">` : ""}
    <span>${escapeHtml(site.title)}</span>
  </a>
  <div class="doc-navbar-items doc-navbar-items--left">
    ${left.map((item) => navLink(item, site.basePath)).join("")}
  </div>
  <div class="doc-navbar-items doc-navbar-items--right">
    ${right.map((item) => navLink(item, site.basePath)).join("")}
    ${dropdown(activeVersion?.label ?? "Version", versionItems)}
    ${dropdown(view.locales.find((l) => l.isActive)?.label ?? "Language", localeItems)}
    <div class="doc-search">
      <span class="doc-search-icon" aria-hidden="true">⌕</span>
      <input type="search" placeholder="Search" aria-label="Search the documentation"
             data-endpoint="${escapeHtml(view.searchEndpoint)}" autocomplete="off">
      <div class="doc-search-results" data-open="false"></div>
    </div>
    ${
      site.colorModeSwitch
        ? '<button class="doc-theme-toggle" type="button" aria-label="Switch between light and dark">◐</button>'
        : ""
    }
  </div>
</nav>

<div class="doc-backdrop" data-open="false"></div>

<div class="doc-layout">
  ${
    view.sidebar.length
      ? `<aside class="doc-sidebar" data-hidden="false" data-mobile-open="false">
          ${renderSidebar(view.sidebar, view.currentSlug, site.basePath, prefix)}
          ${
            site.sidebarHideable
              ? '<button class="doc-sidebar-hide" type="button">◀ Hide the sidebar</button>'
              : ""
          }
        </aside>
        ${
          site.sidebarHideable
            ? '<button class="doc-sidebar-show" type="button" data-visible="false" aria-label="Show the sidebar">▶</button>'
            : ""
        }`
      : ""
  }

  <main class="doc-main">
    <div class="doc-main-inner">
      <article class="doc-article">
        ${
          view.banner
            ? `<div class="doc-version-banner doc-version-banner--${escapeHtml(
                view.banner.kind,
              )}">${view.banner.message}</div>`
            : ""
        }
        ${
          site.showBreadcrumbs && view.breadcrumbs.length > 1
            ? `<nav class="doc-breadcrumbs" aria-label="Breadcrumbs">
                <a href="${home}">Home</a>
                ${view.breadcrumbs
                  .map(
                    (crumb) =>
                      `<span class="doc-breadcrumbs-sep" aria-hidden="true">/</span>${
                        crumb.href
                          ? `<a href="${url(site.basePath, prefix, crumb.href)}">${escapeHtml(
                              crumb.label,
                            )}</a>`
                          : `<span>${escapeHtml(crumb.label)}</span>`
                      }`,
                  )
                  .join("")}
              </nav>`
            : ""
        }
        ${view.body}
        ${
          view.tags.length
            ? `<div class="doc-tags"><strong>Tags:</strong>${view.tags
                .map(
                  (tag) =>
                    `<a class="doc-tag" href="${url(
                      site.basePath,
                      prefix,
                      "tags",
                      encodeURIComponent(tag),
                    )}">${escapeHtml(tag)}</a>`,
                )
                .join("")}</div>`
            : ""
        }
        ${
          (site.showLastUpdated && view.lastUpdated?.at) || view.editUrl
            ? `<div class="doc-meta">
                <span>${
                  view.editUrl
                    ? `<a href="${safeHref(view.editUrl)}">Edit this page</a>`
                    : ""
                }</span>
                <span>${
                  site.showLastUpdated && view.lastUpdated?.at
                    ? `Last updated on ${escapeHtml(
                        view.lastUpdated.at.toISOString().slice(0, 10),
                      )}${
                        view.lastUpdated.by
                          ? ` by ${escapeHtml(view.lastUpdated.by)}`
                          : ""
                      }`
                    : ""
                }</span>
              </div>`
            : ""
        }
        ${
          view.pagination.previous || view.pagination.next
            ? `<nav class="doc-pagination" aria-label="Documentation pages">
                ${
                  view.pagination.previous
                    ? `<a href="${url(site.basePath, prefix, view.pagination.previous.slug)}">
                        <span class="doc-pagination-label">Previous</span>
                        <span class="doc-pagination-title">${escapeHtml(
                          view.pagination.previous.title,
                        )}</span>
                      </a>`
                    : "<span></span>"
                }
                ${
                  view.pagination.next
                    ? `<a class="doc-pagination-next" href="${url(
                        site.basePath,
                        prefix,
                        view.pagination.next.slug,
                      )}">
                        <span class="doc-pagination-label">Next</span>
                        <span class="doc-pagination-title">${escapeHtml(
                          view.pagination.next.title,
                        )}</span>
                      </a>`
                    : "<span></span>"
                }
              </nav>`
            : ""
        }
      </article>
      ${view.hideToc ? "" : renderToc(view.toc, view.tocRange[0], view.tocRange[1])}
    </div>
  </main>
</div>

<footer class="doc-footer${site.footerStyle === "light" ? " doc-footer--light" : ""}">
  <div class="doc-footer-inner">
    ${
      site.footer.length
        ? `<div class="doc-footer-columns">
            ${site.footer
              .map(
                (column) => `<div>
                  <h3>${escapeHtml(column.title)}</h3>
                  <ul>${column.items
                    .map(
                      (item) =>
                        `<li><a href="${safeHref(item.href)}">${escapeHtml(
                          item.label,
                        )}</a></li>`,
                    )
                    .join("")}</ul>
                </div>`,
              )
              .join("")}
          </div>`
        : ""
    }
    ${
      site.footerCopyright
        ? `<div class="doc-footer-copyright">${escapeHtml(site.footerCopyright)}</div>`
        : ""
    }
  </div>
</footer>

<script>${THEME_SCRIPT}</script>
${
  view.needs.usesMermaid
    ? `<script src="${assets(site.basePath)}/mermaid.min.js"></script>
      <script>
        var dark = document.documentElement.dataset.theme === "dark";
        mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "default" });
        document.querySelectorAll(".doc-mermaid").forEach(function (node, i) {
          // A diagram that will not parse must not take the page with it: the
          // source stays on screen, which is more use than an empty box.
          mermaid.render("doc-diagram-" + i, node.textContent)
            .then(function (out) { node.innerHTML = out.svg; })
            .catch(function () {});
        });
      </script>`
    : ""
}
${
  view.needs.usesMath
    ? `<script defer src="${assets(site.basePath)}/katex.min.js"></script>
       <script defer src="${assets(site.basePath)}/katex-auto-render.min.js" onload="renderMathInElement(document.querySelector('.doc-article'), {delimiters:[{left:'$$',right:'$$',display:true},{left:'$',right:'$',display:false}], throwOnError:false});"></script>
       <script>document.querySelectorAll('.doc-math-block').forEach(function(n){n.textContent='$$'+n.textContent+'$$';});</script>`
    : ""
}
</body>
</html>`;
}

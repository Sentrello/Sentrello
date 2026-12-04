/**
 * The stylesheet the public documentation site is served with.
 *
 * Written out rather than built by a bundler because this HTML is assembled on
 * the server per request: the site has no build step, which is the whole point
 * of the content being rows. One inline stylesheet is also one fewer request
 * before a reader sees text, and documentation is read on bad connections.
 *
 * Every colour is a custom property so that the light and dark palettes are
 * the same rules with different values, and so a site's own accent colour can
 * be dropped in without touching anything else.
 */

/** Darkens or lightens a hex colour — the accent needs shades either side. */
export function shade(hex: string, amount: number): string {
  const clean = hex.replace("#", "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean.padEnd(6, "0").slice(0, 6);
  const n = Number.parseInt(full, 16);
  const channel = (shift: number): number => {
    const value = (n >> shift) & 0xff;
    const moved =
      amount < 0 ? value * (1 + amount) : value + (255 - value) * amount;
    return Math.max(0, Math.min(255, Math.round(moved)));
  };
  return `#${[16, 8, 0].map((s) => channel(s).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Relative luminance of a hex colour, per WCAG.
 *
 * Used only to decide contrast, never rendered — the colour itself is always
 * validated to `#rgb`/`#rrggbb` before it reaches here (see manage.ts), so
 * there is nothing here for a hostile value to reach.
 */
function luminance(hex: string): number {
  const clean = hex.replace("#", "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean.padEnd(6, "0").slice(0, 6);
  const n = Number.parseInt(full, 16);
  const channel = (shift: number): number => {
    const c = ((n >> shift) & 0xff) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0);
}

/** WCAG contrast ratio between two colours — 1 (identical) to 21 (black/white). */
export function contrastRatio(a: string, b: string): number {
  const l1 = luminance(a) + 0.05;
  const l2 = luminance(b) + 0.05;
  return l1 > l2 ? l1 / l2 : l2 / l1;
}

/**
 * A business's accent colour, used as text, may not read against its
 * background — a pale yellow or a near-black on the wrong side is legible on
 * a swatch and invisible as a sentence. Rather than refuse the colour (a
 * customer who picked their own brand colour should get their own brand
 * colour) or ignore the problem (documentation somebody cannot read), this
 * pushes it darker or lighter, in the direction the background already
 * demands, until it clears WCAG AA for normal text — 4.5:1 — and stops the
 * moment it does, so a colour that already passes is never touched.
 */
export function readable(fg: string, bg: string, min = 4.5): string {
  const darken = luminance(bg) > 0.5;
  let current = fg;
  for (let i = 0; i < 20 && contrastRatio(current, bg) < min; i++) {
    current = shade(current, darken ? -0.08 : 0.08);
  }
  return current;
}

/**
 * A font-family value is free text going straight into a stylesheet. Already
 * narrowed to a safe character set before it is stored (see manage.ts), but a
 * stylesheet is assembled here from more than one source over time, so this
 * checks again rather than trusting that the caller always will.
 */
function safeFontFamily(value: string | null): string | null {
  if (!value) return null;
  return /^[A-Za-z0-9 ,'"-]{1,120}$/.test(value) ? value : null;
}

/**
 * The one string of this whole stylesheet that a business chooses, dropped
 * straight into a `<style>` block. It is validated as a hex colour before it
 * is ever stored (see manage.ts), but this is the last place it can be
 * checked before it becomes markup — a value that reached this far some other
 * way falls back to the default rather than closing the tag it is sitting in.
 */
function safeHexColor(value: string): string {
  return /^#[0-9a-fA-F]{3,6}$/.test(value) ? value : "#2e8555";
}

export function themeCss(
  primary: string,
  fontFamily: string | null = null,
): string {
  const accent = safeHexColor(primary);
  const lightLightest = shade(accent, 0.9);
  const darkLightest = shade(accent, -0.6);
  const font = safeFontFamily(fontFamily);

  return `
:root {
  --doc-primary: ${accent};
  --doc-primary-dark: ${readable(shade(accent, -0.12), "#ffffff")};
  --doc-primary-darker: ${readable(shade(accent, -0.22), lightLightest)};
  --doc-primary-light: ${shade(accent, 0.15)};
  --doc-primary-lightest: ${lightLightest};

  --doc-bg: #ffffff;
  --doc-bg-subtle: #f6f7f8;
  --doc-surface: #ffffff;
  --doc-text: #1c1e21;
  --doc-text-muted: #606770;
  --doc-border: #dadde1;
  --doc-code-bg: #f6f7f8;
  --doc-navbar-bg: #ffffff;
  --doc-navbar-shadow: 0 1px 2px 0 rgba(0,0,0,.1);
  --doc-footer-bg: #303846;
  --doc-footer-text: #ebedf0;

  /*
   * Elevation, the platform's rule in this page's own vocabulary.
   *
   * Light lifts with a shadow, dark lifts with the surface. A published docs
   * site is a standalone document on the customer's own domain and cannot
   * reach Core's tokens, so it defines its own — but it has two themes, which
   * is the whole reason the rule exists, and four surfaces here were lifting
   * with a black shadow that does nothing on this theme's ground. On dark the
   * dropdown and the search results were --doc-surface over a --doc-navbar-bg
   * of the same #242526: identical lightness, no shadow anyone can see, one
   * flat rectangle. --doc-surface-overlay is the step up that does the work.
   */
  --doc-surface-overlay: #ffffff;
  --doc-shadow-overlay: 0 8px 24px rgba(0,0,0,.12);
  --doc-scrim: rgba(28,30,33,.45);
  --doc-code-highlight: rgba(0,0,0,.07);

  --doc-sidebar-width: 300px;
  --doc-toc-width: 240px;
  --doc-navbar-height: 60px;
  --doc-content-max: 1140px;

  --doc-font: ${font ? `${font}, ` : ""}system-ui, -apple-system, "Segoe UI", Roboto, Ubuntu, Cantarell,
    "Noto Sans", sans-serif, "Apple Color Emoji", "Segoe UI Emoji";
  --doc-font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas,
    "Liberation Mono", monospace;
}

[data-theme="dark"] {
  --doc-bg: #1b1b1d;
  --doc-bg-subtle: #242526;
  --doc-surface: #242526;
  --doc-text: #e3e3e3;
  --doc-text-muted: #a9a9a9;
  --doc-border: #444950;
  --doc-code-bg: #282a36;
  --doc-navbar-bg: #242526;
  --doc-navbar-shadow: 0 1px 2px 0 rgba(0,0,0,.3);
  --doc-footer-bg: #1b1b1d;
  /* The surface does the lifting; the shadow is a deeper well under it. */
  --doc-surface-overlay: #2e3032;
  --doc-shadow-overlay: 0 8px 24px rgba(0,0,0,.5);
  --doc-scrim: rgba(0,0,0,.66);
  --doc-code-highlight: rgba(255,255,255,.08);
  --doc-primary: ${shade(accent, 0.2)};
  --doc-primary-dark: ${readable(accent, "#1b1b1d")};
  --doc-primary-darker: ${readable(shade(accent, -0.22), darkLightest)};
  --doc-primary-lightest: ${darkLightest};
}

* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: calc(var(--doc-navbar-height) + 16px); }
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }

body {
  margin: 0;
  font-family: var(--doc-font);
  font-size: 16px;
  line-height: 1.65;
  color: var(--doc-text);
  background: var(--doc-bg);
  -webkit-font-smoothing: antialiased;
}

a { color: var(--doc-primary-dark); text-decoration: none; }
a:hover { text-decoration: underline; }

/* --- announcement ------------------------------------------------------- */
.doc-announcement {
  display: flex; align-items: center; justify-content: center; gap: 12px;
  padding: 8px 16px; font-size: 14px; text-align: center;
  border-bottom: 1px solid var(--doc-border);
}
.doc-announcement a { text-decoration: underline; color: inherit; }
.doc-announcement-close {
  position: absolute; right: 12px; background: none; border: 0;
  cursor: pointer; font-size: 18px; line-height: 1; color: inherit; opacity: .6;
}
.doc-announcement-close:hover { opacity: 1; }

/* --- navbar ------------------------------------------------------------- */
.doc-navbar {
  position: sticky; top: 0; z-index: 200;
  display: flex; align-items: center; gap: 16px;
  height: var(--doc-navbar-height); padding: 0 16px;
  background: var(--doc-navbar-bg); box-shadow: var(--doc-navbar-shadow);
}
.doc-navbar-brand {
  display: flex; align-items: center; gap: 8px;
  font-weight: 700; font-size: 18px; color: var(--doc-text);
}
.doc-navbar-brand:hover { text-decoration: none; }
.doc-navbar-brand img { height: 32px; width: auto; }
.doc-navbar-items { display: flex; align-items: center; gap: 4px; }
.doc-navbar-items--right { margin-left: auto; }
.doc-navbar-link {
  padding: 6px 12px; border-radius: 6px; font-weight: 500; font-size: 15px;
  color: var(--doc-text);
}
.doc-navbar-link:hover { background: var(--doc-bg-subtle); text-decoration: none; }
.doc-navbar-link[aria-current="page"] { color: var(--doc-primary-dark); }

.doc-dropdown { position: relative; }
.doc-dropdown-menu {
  position: absolute; right: 0; top: calc(100% + 6px); min-width: 160px;
  padding: 6px; border: 1px solid var(--doc-border); border-radius: 8px;
  background: var(--doc-surface-overlay); box-shadow: var(--doc-shadow-overlay);
  display: none; list-style: none; margin: 0;
}
.doc-dropdown[data-open="true"] .doc-dropdown-menu { display: block; }
.doc-dropdown-menu a { display: block; padding: 6px 10px; border-radius: 5px; color: var(--doc-text); font-size: 14px; }
.doc-dropdown-menu a:hover { background: var(--doc-bg-subtle); text-decoration: none; }

.doc-theme-toggle, .doc-menu-toggle {
  display: flex; align-items: center; justify-content: center;
  width: 36px; height: 36px; border: 0; border-radius: 6px;
  background: none; cursor: pointer; color: var(--doc-text);
}
.doc-theme-toggle:hover, .doc-menu-toggle:hover { background: var(--doc-bg-subtle); }
.doc-menu-toggle { display: none; }

.doc-search { position: relative; }
.doc-search input {
  width: 200px; padding: 7px 12px 7px 32px; font: inherit; font-size: 14px;
  border: 1px solid var(--doc-border); border-radius: 20px;
  background: var(--doc-bg-subtle); color: var(--doc-text);
}
.doc-search input:focus { outline: 2px solid var(--doc-primary); outline-offset: -1px; }
.doc-search-icon { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); opacity: .5; pointer-events: none; }
.doc-search-results {
  position: absolute; right: 0; top: calc(100% + 8px); width: 380px; max-height: 60vh;
  overflow-y: auto; padding: 6px; border: 1px solid var(--doc-border);
  border-radius: 8px; background: var(--doc-surface-overlay);
  box-shadow: var(--doc-shadow-overlay); display: none;
}
.doc-search-results[data-open="true"] { display: block; }
.doc-search-result { display: block; padding: 8px 10px; border-radius: 6px; color: var(--doc-text); }
.doc-search-result:hover, .doc-search-result[data-active="true"] { background: var(--doc-bg-subtle); text-decoration: none; }
.doc-search-result strong { display: block; font-size: 14px; }
.doc-search-result span { font-size: 13px; color: var(--doc-text-muted); }
.doc-search-empty { padding: 12px; font-size: 14px; color: var(--doc-text-muted); }

/* --- layout -------------------------------------------------------------
 *
 * dvh, never vh, for anything that holds a scroll.
 *
 * On a phone 100vh is the *largest* the viewport ever gets — the height with
 * the browser's address bar retracted. The navigation drawer is fixed and
 * scrolls inside itself, so a drawer that tall puts its own foot underneath
 * the chrome: the last few pages of a long tree cannot be reached at all, and
 * nothing about the page looks wrong. The sticky sidebar and the table of
 * contents have the same shape on a tablet whose chrome comes and goes.
 */
.doc-layout { display: flex; max-width: 100%; }
.doc-sidebar {
  position: sticky; top: var(--doc-navbar-height); flex: 0 0 var(--doc-sidebar-width);
  width: var(--doc-sidebar-width); height: calc(100dvh - var(--doc-navbar-height));
  overflow-y: auto; padding: 16px 0 32px; border-right: 1px solid var(--doc-border);
}
.doc-sidebar[data-hidden="true"] { display: none; }
.doc-sidebar-menu { list-style: none; margin: 0; padding: 0 12px; }
.doc-sidebar-menu ul { list-style: none; margin: 0; padding-left: 14px; }
.doc-sidebar-item > a, .doc-sidebar-category > button, .doc-sidebar-category > a {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  width: 100%; padding: 6px 12px; margin: 1px 0; border: 0; border-radius: 6px;
  font: inherit; font-size: 14px; text-align: left; color: var(--doc-text);
  background: none; cursor: pointer;
}
.doc-sidebar-item > a:hover, .doc-sidebar-category > button:hover, .doc-sidebar-category > a:hover {
  background: var(--doc-bg-subtle); text-decoration: none;
}
.doc-sidebar-item > a[aria-current="page"] {
  background: var(--doc-primary-lightest); color: var(--doc-primary-darker); font-weight: 600;
}
.doc-sidebar-category > button > .doc-caret, .doc-sidebar-category > a > .doc-caret {
  transition: transform .2s; flex: 0 0 auto;
}
.doc-sidebar-category[data-collapsed="true"] > ul { display: none; }
.doc-sidebar-category[data-collapsed="true"] .doc-caret { transform: rotate(-90deg); }
.doc-sidebar-hide {
  display: flex; align-items: center; gap: 6px; width: 100%;
  padding: 10px 24px; margin-top: 8px; border: 0; border-top: 1px solid var(--doc-border);
  background: none; font: inherit; font-size: 13px; color: var(--doc-text-muted); cursor: pointer;
}
.doc-sidebar-show {
  position: fixed; left: 0; bottom: 24px; z-index: 150; display: none;
  padding: 8px 12px; border: 1px solid var(--doc-border); border-left: 0;
  border-radius: 0 6px 6px 0; background: var(--doc-surface); cursor: pointer;
  color: var(--doc-text);
}
.doc-sidebar-show[data-visible="true"] { display: block; }

.doc-main { flex: 1 1 auto; min-width: 0; display: flex; justify-content: center; }
.doc-main-inner { display: flex; gap: 32px; width: 100%; max-width: var(--doc-content-max); padding: 24px 32px 64px; }
.doc-article { flex: 1 1 auto; min-width: 0; }
.doc-toc {
  position: sticky; top: calc(var(--doc-navbar-height) + 24px); align-self: flex-start;
  flex: 0 0 var(--doc-toc-width); width: var(--doc-toc-width);
  max-height: calc(100dvh - var(--doc-navbar-height) - 48px); overflow-y: auto;
  padding-left: 16px; border-left: 1px solid var(--doc-border);
}
.doc-toc-title { margin: 0 0 8px; font-size: 12px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--doc-text-muted); }
.doc-toc ul { list-style: none; margin: 0; padding: 0; }
.doc-toc li { margin: 0; }
.doc-toc a { display: block; padding: 4px 0; font-size: 14px; color: var(--doc-text-muted); line-height: 1.4; }
.doc-toc a:hover { color: var(--doc-primary-dark); text-decoration: none; }
.doc-toc a[data-active="true"] { color: var(--doc-primary-dark); font-weight: 600; }
.doc-toc-level-3 { padding-left: 14px; }
.doc-toc-level-4 { padding-left: 28px; }

/* --- article ------------------------------------------------------------ */
.doc-breadcrumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 16px; font-size: 14px; color: var(--doc-text-muted); }
.doc-breadcrumbs a { color: var(--doc-text-muted); }
.doc-breadcrumbs-sep { opacity: .5; }

.doc-version-banner {
  padding: 14px 16px; margin-bottom: 24px; border-radius: 8px;
  border: 1px solid var(--doc-border); background: var(--doc-bg-subtle); font-size: 14px;
}
.doc-version-banner--unreleased { border-color: #ffba00; background: rgba(255,186,0,.12); }
.doc-version-banner--unmaintained { border-color: #e13238; background: rgba(225,50,56,.1); }

.doc-article h1 { font-size: 2.4rem; line-height: 1.2; margin: 0 0 24px; }
.doc-article h2 { font-size: 1.6rem; margin: 40px 0 16px; padding-bottom: 6px; border-bottom: 1px solid var(--doc-border); }
.doc-article h3 { font-size: 1.25rem; margin: 32px 0 12px; }
.doc-article h4 { font-size: 1.05rem; margin: 24px 0 10px; }
.doc-article p { margin: 0 0 16px; }
.doc-article ul, .doc-article ol { margin: 0 0 16px; padding-left: 24px; }
.doc-article li { margin: 4px 0; }
.doc-article img { max-width: 100%; height: auto; border-radius: 6px; }
.doc-article blockquote {
  margin: 0 0 16px; padding: 8px 16px; border-left: 4px solid var(--doc-border);
  color: var(--doc-text-muted);
}
.doc-article hr { height: 1px; margin: 32px 0; border: 0; background: var(--doc-border); }
.doc-article table { width: 100%; margin: 0 0 16px; border-collapse: collapse; display: block; overflow-x: auto; }
.doc-article th, .doc-article td { padding: 8px 12px; border: 1px solid var(--doc-border); text-align: left; }
.doc-article thead { background: var(--doc-bg-subtle); }
.doc-article :not(pre) > code {
  padding: .12em .35em; font-family: var(--doc-font-mono); font-size: .9em;
  background: var(--doc-code-bg); border: 1px solid var(--doc-border); border-radius: 4px;
}
.doc-anchor { margin-left: 8px; opacity: 0; color: var(--doc-text-muted); font-weight: 400; }
h1:hover > .doc-anchor, h2:hover > .doc-anchor, h3:hover > .doc-anchor,
h4:hover > .doc-anchor, h5:hover > .doc-anchor, h6:hover > .doc-anchor { opacity: 1; }

/* --- admonitions -------------------------------------------------------- */
.doc-admonition { margin: 0 0 16px; border-radius: 8px; border-left: 6px solid; overflow: hidden; }
.doc-admonition-heading {
  padding: 10px 16px 6px; font-weight: 700; font-size: 13px;
  letter-spacing: .05em; text-transform: uppercase;
}
.doc-admonition-content { padding: 0 16px 4px; }
.doc-admonition-content > :last-child { margin-bottom: 12px; }
.doc-admonition-note { border-color: #606770; background: rgba(96,103,112,.1); }
.doc-admonition-note .doc-admonition-heading { color: #474748; }
.doc-admonition-tip { border-color: #00a400; background: rgba(0,164,0,.1); }
.doc-admonition-tip .doc-admonition-heading { color: #007a00; }
.doc-admonition-info { border-color: #54c7ec; background: rgba(84,199,236,.1); }
.doc-admonition-info .doc-admonition-heading { color: #1c7390; }
.doc-admonition-warning, .doc-admonition-caution { border-color: #ffba00; background: rgba(255,186,0,.1); }
.doc-admonition-warning .doc-admonition-heading, .doc-admonition-caution .doc-admonition-heading { color: #8a6000; }
.doc-admonition-danger { border-color: #fa383e; background: rgba(250,56,62,.1); }
.doc-admonition-danger .doc-admonition-heading { color: #c4262b; }
[data-theme="dark"] .doc-admonition-heading { color: inherit; }

/* --- code --------------------------------------------------------------- */
.doc-code {
  position: relative; margin: 0 0 20px; border-radius: 8px; overflow: hidden;
  background: var(--doc-code-bg); border: 1px solid var(--doc-border);
}
.doc-code-title {
  padding: 8px 16px; font-family: var(--doc-font-mono); font-size: 13px;
  border-bottom: 1px solid var(--doc-border); color: var(--doc-text-muted);
}
.doc-code-pre { margin: 0; padding: 14px 0; overflow-x: auto; }
.doc-code-pre code { display: block; font-family: var(--doc-font-mono); font-size: 14px; line-height: 1.55; }
.doc-code-line { display: block; padding: 0 16px; }
.doc-code-line-highlight {
  background: var(--doc-code-highlight); border-left: 3px solid var(--doc-primary);
  padding-left: 13px; display: block;
}
.doc-code-numbered .doc-code-pre { counter-reset: doc-line; }
.doc-code-numbered .doc-code-line::before {
  counter-increment: doc-line; content: counter(doc-line);
  display: inline-block; width: 2em; margin-right: 12px;
  text-align: right; opacity: .4; user-select: none;
}
.doc-code-copy {
  position: absolute; top: 8px; right: 8px; padding: 4px 10px;
  font: inherit; font-size: 12px; border: 1px solid var(--doc-border);
  border-radius: 6px; background: var(--doc-surface); color: var(--doc-text);
  cursor: pointer; opacity: 0; transition: opacity .15s;
}
.doc-code:hover .doc-code-copy, .doc-code-copy:focus { opacity: 1; }

/* Prism, one palette per mode. */
.token.comment, .token.prolog, .token.cdata { color: #5c6570; }
.token.punctuation { color: #57606a; }
.token.property, .token.tag, .token.boolean, .token.number, .token.constant, .token.symbol { color: #b31d28; }
.token.selector, .token.attr-name, .token.string, .token.char, .token.builtin { color: #116329; }
.token.operator, .token.entity, .token.url { color: #005cc5; }
.token.atrule, .token.attr-value, .token.keyword { color: #cf222e; }
.token.function, .token.class-name { color: #6f42c1; }
.token.regex, .token.important, .token.variable { color: #953800; }
[data-theme="dark"] .token.comment, [data-theme="dark"] .token.prolog,
[data-theme="dark"] .token.cdata { color: #8b949e; }
[data-theme="dark"] .token.punctuation { color: #c9d1d9; }
[data-theme="dark"] .token.property, [data-theme="dark"] .token.tag,
[data-theme="dark"] .token.boolean, [data-theme="dark"] .token.number,
[data-theme="dark"] .token.constant, [data-theme="dark"] .token.symbol { color: #79c0ff; }
[data-theme="dark"] .token.selector, [data-theme="dark"] .token.attr-name,
[data-theme="dark"] .token.string, [data-theme="dark"] .token.char,
[data-theme="dark"] .token.builtin { color: #a5d6ff; }
[data-theme="dark"] .token.operator, [data-theme="dark"] .token.entity,
[data-theme="dark"] .token.url { color: #c9d1d9; }
[data-theme="dark"] .token.regex, [data-theme="dark"] .token.important,
[data-theme="dark"] .token.variable { color: #ffa657; }
[data-theme="dark"] .token.atrule, [data-theme="dark"] .token.attr-value,
[data-theme="dark"] .token.keyword { color: #ff7b72; }
[data-theme="dark"] .token.function, [data-theme="dark"] .token.class-name { color: #d2a8ff; }

/* --- tabs --------------------------------------------------------------- */
.doc-tabs { margin: 0 0 20px; }
.doc-tabs-list { display: flex; gap: 4px; margin: 0 0 -1px; padding: 0; list-style: none; overflow-x: auto; }
.doc-tab {
  padding: 8px 14px; border: 0; border-bottom: 3px solid transparent;
  background: none; font: inherit; font-size: 14px; font-weight: 600;
  color: var(--doc-text-muted); cursor: pointer; white-space: nowrap;
}
.doc-tab[aria-selected="true"] { color: var(--doc-primary-dark); border-bottom-color: var(--doc-primary); }
.doc-tab-panel { padding-top: 16px; }
.doc-tab-panel[hidden] { display: none; }

/* --- diagrams and maths ------------------------------------------------- */
.doc-mermaid { margin: 0 0 20px; padding: 16px; text-align: center; background: var(--doc-bg-subtle); border-radius: 8px; overflow-x: auto; }
.doc-math-block { margin: 0 0 20px; overflow-x: auto; }

/* --- foot of the page --------------------------------------------------- */
.doc-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 32px 0 0; }
.doc-tag {
  padding: 3px 10px; font-size: 13px; border: 1px solid var(--doc-border);
  border-radius: 14px; color: var(--doc-text-muted);
}
.doc-tag:hover { border-color: var(--doc-primary); color: var(--doc-primary-dark); text-decoration: none; }
.doc-meta {
  display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px;
  margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--doc-border);
  font-size: 14px; color: var(--doc-text-muted);
}
.doc-pagination { display: flex; gap: 16px; margin-top: 32px; }
.doc-pagination a {
  flex: 1 1 0; padding: 14px 18px; border: 1px solid var(--doc-border);
  border-radius: 8px; color: var(--doc-text);
}
.doc-pagination a:hover { border-color: var(--doc-primary); text-decoration: none; }
.doc-pagination-next { text-align: right; }
.doc-pagination-label { display: block; font-size: 13px; color: var(--doc-text-muted); }
.doc-pagination-title { display: block; font-weight: 600; color: var(--doc-primary-dark); }

/* --- generated index, tags index, 404 ----------------------------------- */
.doc-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 16px; margin-top: 24px; }
.doc-card { display: block; padding: 16px; border: 1px solid var(--doc-border); border-radius: 8px; color: var(--doc-text); }
.doc-card:hover { border-color: var(--doc-primary); text-decoration: none; }
.doc-card strong { display: block; margin-bottom: 6px; }
.doc-card span { font-size: 14px; color: var(--doc-text-muted); }

/* --- footer ------------------------------------------------------------- */
.doc-footer { padding: 40px 32px 32px; background: var(--doc-footer-bg); color: var(--doc-footer-text); }
.doc-footer--light { background: var(--doc-bg-subtle); color: var(--doc-text); }
.doc-footer-inner { max-width: var(--doc-content-max); margin: 0 auto; }
.doc-footer-columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 32px; }
.doc-footer-columns h3 { margin: 0 0 12px; font-size: 15px; }
.doc-footer-columns ul { list-style: none; margin: 0; padding: 0; }
.doc-footer-columns li { margin: 6px 0; font-size: 14px; }
.doc-footer a { color: inherit; opacity: .85; }
.doc-footer a:hover { opacity: 1; }
.doc-footer-copyright { margin-top: 32px; font-size: 14px; opacity: .7; text-align: center; }

/* --- narrow screens ----------------------------------------------------- */
@media (max-width: 1200px) { .doc-toc { display: none; } }
@media (max-width: 996px) {
  .doc-menu-toggle { display: flex; }
  .doc-search input { width: 150px; }
  .doc-sidebar {
    position: fixed; top: 0; left: 0; z-index: 300; height: 100dvh;
    background: var(--doc-bg); transform: translateX(-100%); transition: transform .2s;
    padding-top: 24px;
  }
  .doc-sidebar[data-mobile-open="true"] { transform: translateX(0); }
  .doc-sidebar-hide, .doc-sidebar-show { display: none; }
  .doc-main-inner { padding: 20px 16px 48px; }
  .doc-navbar-items--left { display: none; }
  .doc-backdrop {
    position: fixed; inset: 0; z-index: 250; background: var(--doc-scrim); display: none;
  }
  .doc-backdrop[data-open="true"] { display: block; }
}
@media (max-width: 620px) {
  .doc-search input { width: 110px; }
  .doc-pagination { flex-direction: column; }
  .doc-article h1 { font-size: 1.9rem; }
}
`;
}

/** Shown only when the script has not built the tab bar. */
export const TABS_FALLBACK_CSS = `
.doc-tab-fallback {
  margin: 0 0 8px; font-size: 13px; font-weight: 700; letter-spacing: .04em;
  text-transform: uppercase; color: var(--doc-text-muted);
}
.doc-tabs-list ~ .doc-tab-panel .doc-tab-fallback { display: none; }
`;

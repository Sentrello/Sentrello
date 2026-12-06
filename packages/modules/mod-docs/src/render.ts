import MarkdownIt, { type MarkdownIt as MarkdownParser } from "markdown-it";
import anchor from "markdown-it-anchor";
import container from "markdown-it-container";
import Prism from "prismjs";
import "prismjs/components/prism-typescript";
import "prismjs/components/prism-jsx";
import "prismjs/components/prism-tsx";
import "prismjs/components/prism-bash";
import "prismjs/components/prism-json";
import "prismjs/components/prism-yaml";
import "prismjs/components/prism-sql";
import "prismjs/components/prism-python";
import "prismjs/components/prism-diff";

/**
 * Turning a page's markdown into the HTML a reader gets.
 *
 * A page could be compiled as a program: markdown with JSX in it, where any
 * component in scope can be called and arbitrary expressions run at build
 * time. That is reasonable when the only people who can write a page are
 * the people who can already deploy the site. It is not reasonable here, where
 * a page is a row somebody edits from a screen, and the person with the
 * "docs.write" permission is a technical writer rather than someone we have
 * decided to trust with code execution.
 *
 * So: markdown, plus a fixed set of named blocks. Anything the parser does not
 * recognise is left as text rather than evaluated — a page containing
 * `<Foo />` publishes a page that says `<Foo />`, which is a typo somebody can
 * see, rather than an error or a program. Same reasoning as the newsletter's
 * placeholders.
 *
 * HTML in source is disabled for the same reason. It is the single switch
 * between "a writer can format a page" and "a writer can add a script tag to
 * a page served on the company's own domain".
 */

/** A heading, for the contents panel beside the page. */
export interface TocEntry {
  id: string;
  text: string;
  level: number;
}

export interface Rendered {
  html: string;
  toc: TocEntry[];
  /** Whether the page needs the maths or diagram code loading. */
  usesMath: boolean;
  usesMermaid: boolean;
}

/** The admonition kinds docs folders already use, and the title each gets when the page gives none. */
const ADMONITIONS: Record<string, string> = {
  note: "note",
  tip: "tip",
  info: "info",
  warning: "warning",
  danger: "danger",
  caution: "caution",
};

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** `:::tip[Try this]` — the bracketed part replaces the default heading. */
function admonitionTitle(info: string, kind: string): string {
  const match = info.match(/\[(.+)\]\s*$/);
  return match?.[1] ? match[1] : (ADMONITIONS[kind] ?? kind);
}

/**
 * Code fence metadata: ```ts title="a.ts" showLineNumbers {1,3-5}
 *
 * Parsed here rather than in the highlighter so that an unreadable range is
 * simply no highlighting, never a failed render.
 */
export function parseFenceInfo(info: string): {
  lang: string;
  title?: string;
  lineNumbers: boolean;
  highlight: Set<number>;
} {
  const lang = (info.trim().split(/[\s{]/)[0] ?? "").toLowerCase();
  const title = info.match(/title="([^"]*)"/)?.[1];
  const highlight = new Set<number>();
  const ranges = info.match(/\{([\d,\s-]+)\}/)?.[1];
  if (ranges) {
    for (const part of ranges.split(",")) {
      const [from, to] = part
        .trim()
        .split("-")
        .map((n) => Number.parseInt(n, 10));
      if (!Number.isFinite(from)) continue;
      for (
        let i = from as number;
        i <= (Number.isFinite(to) ? (to as number) : (from as number));
        i++
      ) {
        highlight.add(i);
      }
    }
  }
  return {
    lang,
    ...(title === undefined ? {} : { title }),
    lineNumbers: /\bshowLineNumbers\b/.test(info),
    highlight,
  };
}

/**
 * The comment markers that highlight lines from inside the code, already
 * common in docs folders, so a snippet copied out of a working file keeps its
 * highlighting.
 * They are removed from what the reader sees — leaving them in would put
 * `// highlight-next-line` into every copied snippet.
 */
export function applyHighlightComments(
  code: string,
  already: Set<number>,
): { code: string; highlight: Set<number> } {
  const out: string[] = [];
  const highlight = new Set(already);
  let inBlock = false;
  for (const line of code.split("\n")) {
    const bare = line.trim();
    if (/^(\/\/|#|\/\*|<!--)\s*highlight-next-line/.test(bare)) {
      highlight.add(out.length + 1);
      continue;
    }
    if (/^(\/\/|#|\/\*|<!--)\s*highlight-start/.test(bare)) {
      inBlock = true;
      continue;
    }
    if (/^(\/\/|#|\/\*|<!--)\s*highlight-end/.test(bare)) {
      inBlock = false;
      continue;
    }
    out.push(line);
    if (inBlock) highlight.add(out.length);
  }
  return { code: out.join("\n"), highlight };
}

function makeParser(): MarkdownParser {
  const md = new MarkdownIt({
    // Off, deliberately. See the note at the top of this file.
    html: false,
    linkify: true,
    typographer: false,
  });

  md.use(anchor, {
    slugify: slug,
    permalink: anchor.permalink.linkInsideHeader({
      symbol: "#",
      placement: "after",
      class: "doc-anchor",
      ariaHidden: true,
    }),
  });

  for (const kind of Object.keys(ADMONITIONS)) {
    md.use(container, kind, {
      // The default test splits the info string on spaces, so `:::tip[Title]`
      // is read as a container named `tip[Title]` and does not match — the
      // titled form, which is the one worth having, silently stayed as text.
      validate(params: string) {
        const name = params.trim().split(/[\s[]/)[0];
        return name === kind;
      },
      render(tokens: { info: string; nesting: number }[], idx: number) {
        const token = tokens[idx];
        if (!token) return "";
        if (token.nesting === 1) {
          const title = admonitionTitle(token.info, kind);
          return `<div class="doc-admonition doc-admonition-${kind}"><div class="doc-admonition-heading">${escapeHtml(title)}</div><div class="doc-admonition-content">`;
        }
        return "</div></div>\n";
      },
    });
  }

  // Tabs. Elsewhere these are often components a page calls; a page here says
  //
  //   :::tabs
  //   ==option npm
  //   npm install
  //   ==option bun
  //   bun install
  //   :::
  //
  // which is the same product without the page being a program. `groupId` on
  // the opening line links tab sets across a page, so picking "bun" once picks
  // it everywhere — the behaviour that makes tabs worth having on an install
  // page, and the part a naive version leaves out.
  md.use(container, "tabs", {
    validate: (params: string) => params.trim().split(/[\s[]/)[0] === "tabs",
    render(tokens: { info: string; nesting: number }[], idx: number) {
      const token = tokens[idx];
      if (!token) return "";
      if (token.nesting !== 1) return "</div>\n";
      const group = token.info.match(/groupId="([^"]*)"/)?.[1] ?? "";
      return `<div class="doc-tabs" data-group="${escapeHtml(group)}">`;
    },
  });

  // One tab. Only the panels are rendered here; the row of buttons above them
  // is built in the browser from these, which means a reader with no
  // JavaScript sees every panel in full with its label above it rather than
  // one panel and no way to reach the others.
  md.use(container, "tab", {
    validate: (params: string) => params.trim().split(/\s/)[0] === "tab",
    render(tokens: { info: string; nesting: number }[], idx: number) {
      const token = tokens[idx];
      if (!token) return "";
      if (token.nesting !== 1) return "</div>\n";
      const label =
        token.info
          .trim()
          .replace(/^tab\s*/, "")
          .trim() || "Tab";
      return (
        `<div class="doc-tab-panel" data-label="${escapeHtml(label)}">` +
        `<div class="doc-tab-fallback">${escapeHtml(label)}</div>`
      );
    },
  });

  /**
   * Code fences.
   *
   * Highlighted here rather than in the browser: a documentation page that
   * renders as unstyled text for a moment and then reflows is the single most
   * noticeable difference between a real documentation site and a homemade
   * one, and it costs a reader their place on the page.
   */
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    if (!token) return "";
    const meta = parseFenceInfo(token.info);

    if (meta.lang === "mermaid") {
      // Handed to the browser as text. The diagram library draws it, and
      // failing to draw one must never take the page down with it.
      return `<pre class="doc-mermaid">${escapeHtml(token.content)}</pre>\n`;
    }
    if (meta.lang === "math") {
      return `<div class="doc-math-block">${escapeHtml(token.content)}</div>\n`;
    }

    const { code, highlight } = applyHighlightComments(
      token.content.replace(/\n$/, ""),
      meta.highlight,
    );

    // An unknown language is plain text, never an error: a page must not fail
    // to render because somebody wrote ```rustlang.
    const grammar = Prism.languages[meta.lang];
    const highlighted = grammar
      ? Prism.highlight(code, grammar, meta.lang)
      : escapeHtml(code);

    const lines = highlighted.split("\n");
    const body = lines
      .map((line, i) => {
        const cls = highlight.has(i + 1) ? " doc-code-line-highlight" : "";
        return `<span class="doc-code-line${cls}">${line || " "}</span>`;
      })
      .join("\n");

    const header = meta.title
      ? `<div class="doc-code-title">${escapeHtml(meta.title)}</div>`
      : "";
    const numbers = meta.lineNumbers ? " doc-code-numbered" : "";

    return `<div class="doc-code${numbers}" data-language="${escapeHtml(meta.lang || "text")}">${header}<button class="doc-code-copy" type="button" aria-label="Copy code">Copy</button><pre class="doc-code-pre"><code class="language-${escapeHtml(meta.lang || "text")}">${body}</code></pre></div>\n`;
  };

  return md;
}

/** Heading ids: what a link in the contents panel points at. */
export function slug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * A link written `/pro` on a site published at `/docs`.
 *
 * Every page writes its cross-links from the root of the documentation —
 * `/pro`, `/modules/shop` — because that is what they are relative to, and a
 * page that had to know it was published under `/docs` could not be moved.
 * Nothing rewrote them, so each one left as it was written and answered 404:
 * the sidebar went to `/docs/pro` while the same link in the body went to
 * `/pro`, on the same page, in the same release.
 *
 * Only root-relative `href`s are touched. An absolute address belongs to
 * somebody else, an anchor belongs to this page, and one that already carries
 * the base path has been through here.
 */
function onBasePath(html: string, basePath: string): string {
  const base = withoutTrailingSlashes(basePath);
  if (!base) return html;
  // A picture's `src` too: a synced page's pictures are written from the root
  // of the site (`/_assets/images/…`), exactly as its links are.
  return html.replace(
    /(href|src)="\/(?!\/)([^"]*)"/g,
    (whole, attr: string, rest: string) =>
      rest === base.slice(1) || rest.startsWith(`${base.slice(1)}/`)
        ? whole
        : `${attr}="${base}/${rest}"`,
  );
}

/**
 * Slashes off the end. A loop and not `/\/+$/`: the pattern starts again at
 * every slash of a long run that stops short of the end, so a path of ten
 * thousand slashes and a letter costs a hundred million steps.
 */
export function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end--;
  return text.slice(0, end);
}

/** Slashes off both ends, for the same reason and the same way. */
export function trimSlashes(text: string): string {
  const cut = withoutTrailingSlashes(text);
  let start = 0;
  while (start < cut.length && cut[start] === "/") start++;
  return cut.slice(start);
}

let parser: MarkdownParser | undefined;

export function render(markdown: string, basePath = ""): Rendered {
  parser ??= makeParser();

  const toc: TocEntry[] = [];
  const seen = new Map<string, number>();
  let usesMath = false;
  let usesMermaid = false;

  // Headings, taken from the token stream rather than from the HTML: parsing
  // our own output back to find them would break the moment a heading contains
  // a link, which they do.
  const tokens = parser.parse(markdown, {});
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i];
    const inline = tokens[i + 1];
    if (open?.type !== "heading_open" || !inline) continue;
    const level = Number.parseInt(open.tag.slice(1), 10);
    const text = inline.content.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();
    const base = slug(text);
    // Two headings with the same words get distinct ids, the second ending
    // `-1`, so the second one is still linkable.
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    toc.push({ id: count === 0 ? base : `${base}-${count}`, text, level });
  }

  for (const token of tokens) {
    if (token.type !== "fence") continue;
    const lang = (token.info.trim().split(/[\s{]/)[0] ?? "").toLowerCase();
    if (lang === "mermaid") usesMermaid = true;
    if (lang === "math") usesMath = true;
  }
  if (/\$\$[\s\S]+?\$\$/.test(markdown)) usesMath = true;

  return {
    html: onBasePath(parser.render(markdown), basePath),
    toc,
    usesMath,
    usesMermaid,
  };
}

import { describe, expect, test } from "bun:test";
import { applyHighlightComments, parseFenceInfo, render, slug } from "./render";

/**
 * A page is a row somebody edits from a screen. The person with permission to
 * write documentation is a technical writer, not somebody we have decided to
 * trust with code execution on the company's own domain — so these are the
 * tests that matter most in this file.
 */
describe("what a page is not allowed to do", () => {
  test("a script tag is text, not a script", () => {
    const { html } = render("Hello\n\n<script>alert(1)</script>\n");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  test("raw HTML is escaped whole, so no attribute of it is live", () => {
    // The escaped text still contains the word "onerror", which is fine and is
    // the point: it is inside &lt;img&gt;, so there is no tag and no
    // attribute. The property worth asserting is that no element was created.
    const { html } = render('<img src=x onerror="alert(1)">\n');
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  test("an unknown block is left alone rather than evaluated", () => {
    // The newsletter makes the same promise about placeholders: what the
    // parser does not recognise publishes as itself, so a mistake is a visible
    // typo rather than a program.
    const { html } = render(":::nope\ninside\n:::\n");
    expect(html).toContain(":::nope");
    expect(html).not.toContain("doc-admonition");
  });

  test("a javascript: url never becomes a link", () => {
    // markdown-it refuses the destination outright, so the line publishes as
    // the literal text somebody typed. The text is harmless; an href would
    // not be, so that is what this asserts.
    const { html } = render("[click](javascript:alert(1))\n");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain('href="javascript:');
  });

  test("an ordinary link still works", () => {
    // Guarding the test above: a renderer that made no links at all would pass
    // it, and would be useless.
    const { html } = render("[guide](/guide)\n");
    expect(html).toContain('href="/guide"');
  });
});

describe("admonitions", () => {
  test("each kind renders with its own name as the heading", () => {
    for (const kind of [
      "note",
      "tip",
      "info",
      "warning",
      "danger",
      "caution",
    ]) {
      const { html } = render(`:::${kind}\nBody.\n:::\n`);
      expect(html).toContain(`doc-admonition-${kind}`);
      expect(html).toContain(`>${kind}<`);
    }
  });

  test("a bracketed title replaces the default heading", () => {
    // This is the form that silently did not work: the container's default
    // test splits the info string on spaces, so `tip[Try this]` matched no
    // container at all and the whole block published as text.
    const { html } = render(":::tip[Try this]\nBody.\n:::\n");
    expect(html).toContain("doc-admonition-tip");
    expect(html).toContain(">Try this<");
  });

  test("a title is escaped", () => {
    const { html } = render(":::note[<b>x</b>]\nBody.\n:::\n");
    expect(html).not.toContain("<b>x</b>");
  });
});

describe("code blocks", () => {
  test("a title, line numbers and a highlighted range are all honoured", () => {
    const { html } = render(
      '```ts title="server.ts" showLineNumbers {2-3}\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n```\n',
    );
    expect(html).toContain(">server.ts<");
    expect(html).toContain("doc-code-numbered");
    expect(html.match(/doc-code-line-highlight/g)).toHaveLength(2);
  });

  test("highlight comments are obeyed and then removed", () => {
    // Left in, they end up in every snippet a reader copies.
    const { html } = render(
      "```js\n// highlight-next-line\nconst a = 1;\nconst b = 2;\n```\n",
    );
    expect(html).not.toContain("highlight-next-line");
    expect(html.match(/doc-code-line-highlight/g)).toHaveLength(1);
  });

  test("an unknown language renders as plain text rather than failing", () => {
    const { html } = render("```rustlang\nfn main() {}\n```\n");
    expect(html).toContain("fn main()");
  });

  test("code is escaped even when it is not highlighted", () => {
    const { html } = render("```rustlang\n<script>alert(1)</script>\n```\n");
    expect(html).not.toContain("<script>");
  });

  test("mermaid and math are handed to the browser, not highlighted", () => {
    const diagram = render("```mermaid\ngraph TD;\nA-->B;\n```\n");
    expect(diagram.usesMermaid).toBe(true);
    expect(diagram.html).toContain("doc-mermaid");

    const math = render("```math\nI = \\int_0^{2\\pi}\n```\n");
    expect(math.usesMath).toBe(true);
  });

  test("a page that uses neither says so, so neither is loaded", () => {
    const { usesMath, usesMermaid } = render("# Plain\n\nWords only.\n");
    expect(usesMath).toBe(false);
    expect(usesMermaid).toBe(false);
  });

  test("display math in dollars is noticed too", () => {
    expect(render("$$\nx = 1\n$$\n").usesMath).toBe(true);
  });
});

describe("the contents panel", () => {
  test("headings come out in order, with their levels", () => {
    const { toc } = render("# One\n\n## Two\n\n### Three\n\n## Four\n");
    expect(toc.map((t) => [t.level, t.text])).toEqual([
      [1, "One"],
      [2, "Two"],
      [3, "Three"],
      [2, "Four"],
    ]);
  });

  test("a repeated heading still gets a link of its own", () => {
    const { toc } = render("## Setup\n\n## Setup\n\n## Setup\n");
    expect(toc.map((t) => t.id)).toEqual(["setup", "setup-1", "setup-2"]);
  });

  test("a heading containing a link reads as its words", () => {
    // Taken from the token stream rather than from our own HTML, which is what
    // makes this work.
    const { toc } = render("## See [the guide](/guide) first\n");
    expect(toc[0]?.text).toBe("See the guide first");
  });

  test("every heading id matches the anchor in the html", () => {
    const { toc, html } = render("## Getting started\n\n## Getting started\n");
    for (const entry of toc) {
      expect(html).toContain(`id="${entry.id}"`);
    }
  });
});

describe("slugs", () => {
  test("punctuation goes, spaces become dashes, case folds", () => {
    expect(slug("Getting Started: the Basics!")).toBe(
      "getting-started-the-basics",
    );
  });

  test("letters outside English survive", () => {
    // A site published in more than one language is the whole point of having
    // locales, and stripping accents would make French headings unlinkable.
    expect(slug("Déploiement")).toBe("déploiement");
  });
});

describe("fence metadata", () => {
  test("a range and a list both expand", () => {
    expect([...parseFenceInfo("js {1,3-5}").highlight]).toEqual([1, 3, 4, 5]);
  });

  test("an unreadable range is no highlighting rather than a failure", () => {
    expect([...parseFenceInfo("js {oops}").highlight]).toEqual([]);
  });

  test("the language is the first word, whatever follows it", () => {
    expect(parseFenceInfo('tsx title="a.tsx" showLineNumbers').lang).toBe(
      "tsx",
    );
    expect(parseFenceInfo("ts{1}").lang).toBe("ts");
  });
});

describe("highlight comments", () => {
  test("a start/end block highlights everything between", () => {
    const { code, highlight } = applyHighlightComments(
      ["a", "// highlight-start", "b", "c", "// highlight-end", "d"].join("\n"),
      new Set(),
    );
    expect(code.split("\n")).toEqual(["a", "b", "c", "d"]);
    expect([...highlight].sort()).toEqual([2, 3]);
  });

  test("hash and html comment markers work, for shell and markup", () => {
    const hash = applyHighlightComments("# highlight-next-line\nx", new Set());
    expect([...hash.highlight]).toEqual([1]);
    const html = applyHighlightComments(
      "<!-- highlight-next-line -->\nx",
      new Set(),
    );
    expect([...html.highlight]).toEqual([1]);
  });

  test("ranges given in the fence survive the comment pass", () => {
    const { highlight } = applyHighlightComments("a\nb", new Set([2]));
    expect(highlight.has(2)).toBe(true);
  });
});

describe("tabs", () => {
  const source = [
    '::::tabs groupId="pm"',
    "",
    ":::tab npm",
    "one",
    ":::",
    "",
    ":::tab bun",
    "two",
    ":::",
    "",
    "::::",
    "",
  ].join("\n");

  test("each tab becomes a labelled panel", () => {
    const { html } = render(source);
    expect(html).toContain('data-group="pm"');
    expect(
      [...html.matchAll(/data-label="([^"]*)"/g)].map((m) => m[1]),
    ).toEqual(["npm", "bun"]);
  });

  test("every panel carries its label as readable text", () => {
    // The row of buttons is built in the browser. Without that script a reader
    // must still see all the panels, each headed by which one it is — a worse
    // page, never a wrong one.
    const { html } = render(source);
    expect(html.match(/doc-tab-fallback/g)).toHaveLength(2);
    expect(html).toContain(">npm<");
    expect(html).toContain(">bun<");
  });

  test("a tab with no label still renders", () => {
    const { html } = render(":::tab\nbody\n:::\n");
    expect(html).toContain('data-label="Tab"');
  });

  test("a label is escaped", () => {
    const { html } = render(":::tab <img src=x>\nbody\n:::\n");
    expect(html).not.toContain("<img");
  });
});

/**
 * A link written `/pro` on a site published at `/docs`.
 *
 * Every page writes its cross-links from the root of the documentation, because
 * that is what they are relative to and a page that had to know where it was
 * published could not be moved. Nothing rewrote them, so the sidebar went to
 * `/docs/pro` while the same link in the body of the same page went to `/pro`
 * and answered 404 — on every page, in every release, since the site existed.
 */
test("a root-relative link is published under the site's base path", () => {
  const { html } = render(
    "See [Pro](/pro) and [the Shop](/modules/shop).",
    "/docs",
  );
  expect(html).toContain('href="/docs/pro"');
  expect(html).toContain('href="/docs/modules/shop"');
});

test("nothing else is touched", () => {
  const { html } = render(
    "[out](https://example.com/pro) · [here](#section) · [done](/docs/pro)",
    "/docs",
  );
  // Somebody else's site, this page, and one that has already been through.
  expect(html).toContain('href="https://example.com/pro"');
  expect(html).toContain('href="#section"');
  expect(html).toContain('href="/docs/pro"');
  expect(html).not.toContain("/docs/docs/");
});

test("a site published at the root is left alone", () => {
  const { html } = render("[Pro](/pro)", "");
  expect(html).toContain('href="/pro"');
});

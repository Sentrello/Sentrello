import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  asBoolean,
  asList,
  asNumber,
  asString,
  parseFrontmatter,
} from "./frontmatter";
import { testConnection } from "./github";
import {
  type SourceFile,
  importFiles,
  labelFromName,
  stripNumberPrefix,
  titleFromBody,
} from "./import";

const file = (path: string, content: string): SourceFile => ({ path, content });

describe("the header block", () => {
  test("scalars, lists and both list forms", () => {
    const { data } = parseFrontmatter(
      [
        "---",
        "title: Getting started",
        "sidebar_position: 2",
        "draft: true",
        "tags: [setup, install]",
        "keywords:",
        "  - one",
        "  - two",
        "---",
        "",
        "# Body",
        "",
      ].join("\n"),
    );
    expect(data).toEqual({
      title: "Getting started",
      sidebar_position: 2,
      draft: true,
      tags: ["setup", "install"],
      keywords: ["one", "two"],
    });
  });

  test("a colon inside a quoted value is part of the value", () => {
    const { data } = parseFrontmatter(
      '---\ntitle: "Sentrello: the platform"\n---\nx\n',
    );
    expect(data.title).toBe("Sentrello: the platform");
  });

  test("a version-like string stays a string", () => {
    // "1.2.3" becoming 1.2 would be a silent corruption of somebody's content.
    const { data } = parseFrontmatter(
      "---\nlabel: 1.2.3\nnumber: 1.5\n---\nx\n",
    );
    expect(data.label).toBe("1.2.3");
    expect(data.number).toBe(1.5);
  });

  test("a line it cannot read costs that line, not the page", () => {
    const { data, body, skipped } = parseFrontmatter(
      "---\ntitle: Fine\nthis is not a pair\n---\n\n# Kept\n",
    );
    expect(data.title).toBe("Fine");
    expect(skipped).toEqual(["this is not a pair"]);
    expect(body).toContain("# Kept");
  });

  test("an unterminated block is not a header", () => {
    // Treating the rest of the file as a header would publish an empty page.
    const source = "---\ntitle: Broken\n\n# Still content\n";
    const { data, body } = parseFrontmatter(source);
    expect(data).toEqual({});
    expect(body).toContain("# Still content");
  });

  test("a file with no header is all body", () => {
    const { data, body } = parseFrontmatter("# Just a page\n");
    expect(data).toEqual({});
    expect(body).toBe("# Just a page\n");
  });

  test("a byte order mark does not hide the header", () => {
    // Files written on Windows carry one, and it made the first line unmatchable.
    const { data } = parseFrontmatter("﻿---\ntitle: Windows\n---\nx\n");
    expect(data.title).toBe("Windows");
  });

  test("carriage returns do not end up inside values", () => {
    const { data } = parseFrontmatter("---\r\ntitle: CRLF\r\n---\r\nx\r\n");
    expect(data.title).toBe("CRLF");
  });

  test("an empty key is an empty list, not a missing one", () => {
    const { data } = parseFrontmatter("---\ntags:\n---\nx\n");
    expect(data.tags).toEqual([]);
  });

  test("reading a value never throws on the wrong type", () => {
    expect(asString(42)).toBe("42");
    expect(asString(true)).toBeUndefined();
    expect(asNumber("7")).toBe(7);
    expect(asNumber("seven")).toBeUndefined();
    expect(asBoolean("true")).toBe(true);
    expect(asList("one")).toEqual(["one"]);
    expect(asList(undefined)).toEqual([]);
  });
});

describe("names and titles", () => {
  test("a number prefix orders a file without appearing in its address", () => {
    expect(stripNumberPrefix("01-getting-started")).toEqual({
      position: 1,
      rest: "getting-started",
    });
    expect(stripNumberPrefix("getting-started")).toEqual({
      position: null,
      rest: "getting-started",
    });
  });

  test("a title is taken from the first heading when the header has none", () => {
    expect(titleFromBody("Some text\n\n# The Title\n\n## Later\n")).toBe(
      "The Title",
    );
    expect(titleFromBody("## Only a subheading\n")).toBeUndefined();
  });

  test("a closing run of # is not the title, and a long one is not slow", () => {
    expect(titleFromBody("# The Title ##  \r\n")).toBe("The Title");
    expect(titleFromBody("# C# and F#\n")).toBe("C# and F");
    expect(titleFromBody("# ###\n")).toBe("#");
    expect(titleFromBody("#NoSpace\n#\n# \n# Real\n")).toBe("Real");
    // A hundred thousand of each, and a letter after them so nothing matches
    // at the end: quadratic or worse as a pattern, and this never returned.
    const started = performance.now();
    const long = `# x${" ".repeat(100_000)}${"#".repeat(100_000)}${" ".repeat(100_000)}y`;
    expect(titleFromBody(long)).toBe(long.slice(2));
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a label falls back to the file name, made readable", () => {
    expect(labelFromName("getting-started")).toBe("Getting started");
  });
});

describe("a repository becomes a site", () => {
  const files = [
    file(
      "intro.md",
      "---\ntitle: Introduction\nsidebar_position: 1\n---\n\nHello.\n",
    ),
    file(
      "01-guides/_category_.json",
      '{"label":"Guides","position":2,"link":{"type":"generated-index","description":"How to."}}',
    ),
    file("01-guides/install.md", "# Install\n\nRun it.\n"),
    file(
      "01-guides/index.md",
      "---\ntitle: Guides overview\n---\n\nAll guides.\n",
    ),
  ];
  const result = importFiles(files);

  test("a top-level file is a top-level page", () => {
    const intro = result.pages.find((p) => p.slug === "intro");
    expect(intro?.title).toBe("Introduction");
    expect(intro?.categoryPath).toBe(null);
    expect(intro?.position).toBe(1);
  });

  test("a number prefix orders the directory but stays out of the address", () => {
    expect(result.pages.map((p) => p.slug)).toContain("guides/install");
    const guides = result.categories.find((c) => c.path === "01-guides");
    expect(guides?.slug).toBe("guides");
    expect(guides?.position).toBe(2);
  });

  test("_category_.json names the section and says what clicking it does", () => {
    const guides = result.categories.find((c) => c.path === "01-guides");
    expect(guides?.label).toBe("Guides");
    expect(guides?.linkType).toBe("generated-index");
    expect(guides?.description).toBe("How to.");
  });

  test("index.md is the directory's own page, not a page inside it", () => {
    const overview = result.pages.find((p) => p.slug === "guides");
    expect(overview?.title).toBe("Guides overview");
    expect(overview?.categoryPath).toBe(null);
  });

  test("readme.md and a file named after its directory do the same", () => {
    for (const name of ["README.md", "guides.md"]) {
      const one = importFiles([file(`guides/${name}`, "# Overview\n")]);
      expect(one.pages[0]?.slug).toBe("guides");
    }
  });

  test("a title comes from the first heading when the header has none", () => {
    expect(result.pages.find((p) => p.slug === "guides/install")?.title).toBe(
      "Install",
    );
  });
});

describe("what is not a page", () => {
  test("a leading underscore means a partial", () => {
    const result = importFiles([
      file("_partial.md", "# Not a page\n"),
      file("_shared/note.md", "# Also not\n"),
      file("real.md", "# Yes\n"),
    ]);
    expect(result.pages.map((p) => p.slug)).toEqual(["real"]);
  });

  test("files that are not markdown are ignored", () => {
    const result = importFiles([
      file("image.png", "binary"),
      file("notes.txt", "text"),
      file("page.mdx", "# Yes\n"),
    ]);
    expect(result.pages.map((p) => p.slug)).toEqual(["page"]);
  });
});

describe("what the sync has to report rather than guess", () => {
  test("two files claiming one address", () => {
    // Whichever won, a link somebody already sent would point at the wrong
    // page half the time.
    const result = importFiles([
      file("a.md", "---\nslug: same\n---\n# A\n"),
      file("b.md", "---\nslug: same\n---\n# B\n"),
    ]);
    expect(result.problems.join(" ")).toContain("both claim /same");
  });

  test("a category file that will not parse costs the label, not the pages", () => {
    const result = importFiles([
      file("guides/_category_.json", "{ not json,, }"),
      file("guides/one.md", "# One\n"),
    ]);
    expect(result.pages.map((p) => p.slug)).toEqual(["guides/one"]);
    expect(result.categories[0]?.label).toBe("Guides");
    expect(result.problems.join(" ")).toContain("not valid JSON");
  });

  test("an unreadable header line is reported with its file", () => {
    const result = importFiles([
      file("a.md", "---\ntitle: A\nbroken line\n---\n# A\n"),
    ]);
    expect(result.problems.join(" ")).toContain("a.md");
    expect(result.pages[0]?.title).toBe("A");
  });
});

describe("frontmatter that overrides the file layout", () => {
  test("an explicit slug wins over the path", () => {
    const result = importFiles([
      file("deep/nested/page.md", "---\nslug: /somewhere-else\n---\n# X\n"),
    ]);
    expect(result.pages[0]?.slug).toBe("somewhere-else");
  });

  test("draft and unlisted carry through", () => {
    const result = importFiles([
      file("a.md", "---\ndraft: true\n---\n# A\n"),
      file("b.md", "---\nunlisted: true\n---\n# B\n"),
    ]);
    expect(result.pages.find((p) => p.slug === "a")?.draft).toBe(true);
    expect(result.pages.find((p) => p.slug === "b")?.unlisted).toBe(true);
  });

  test("the contents panel range carries through", () => {
    const result = importFiles([
      file(
        "a.md",
        "---\ntoc_min_heading_level: 3\ntoc_max_heading_level: 4\nhide_table_of_contents: true\n---\n# A\n",
      ),
    ]);
    const page = result.pages[0];
    expect([
      page?.tocMinHeading,
      page?.tocMaxHeading,
      page?.hideTableOfContents,
    ]).toEqual([3, 4, true]);
  });
});

describe("a section and its own page are one thing", () => {
  test("a directory with an index page opens that page", () => {
    // Otherwise the section and its index appear as two entries with the same
    // name, which reads as a duplicate however it is arranged.
    const result = importFiles([
      file("guides/index.md", "---\ntitle: Guides\n---\n# Guides\n"),
      file("guides/one.md", "# One\n"),
    ]);
    const guides = result.categories.find((c) => c.path === "guides");
    expect(guides?.linkType).toBe("doc");
    expect(guides?.linkSlug).toBe("guides");
  });

  test("a directory without one opens nothing", () => {
    const result = importFiles([file("guides/one.md", "# One\n")]);
    const guides = result.categories.find((c) => c.path === "guides");
    expect(guides?.linkType).toBe("none");
    expect(guides?.linkSlug).toBe(null);
  });

  test("the category file still wins", () => {
    // Somebody who asks for a generated index gets one, index page or not.
    const result = importFiles([
      file("guides/_category_.json", '{"link":{"type":"generated-index"}}'),
      file("guides/index.md", "# Guides\n"),
    ]);
    const guides = result.categories.find((c) => c.path === "guides");
    expect(guides?.linkType).toBe("generated-index");
    expect(guides?.linkSlug).toBe(null);
  });
});

describe("how a public repository's files are read", () => {
  const source = readFileSync(`${import.meta.dir}/github.ts`, "utf8");

  test("without a token, contents come from the CDN rather than the API", () => {
    // The API allows sixty requests an hour unauthenticated, and this needs one
    // per file. Twenty-five pages spend half the allowance on a single sync,
    // and the hourly job then fails for the rest of the day with a message
    // about a token, on a repository that never needed one.
    expect(source).toContain("raw.githubusercontent.com");
    expect(source).toContain("if (!connection.token)");
  });

  test("the tree listing is still one request, whoever is asking", () => {
    expect(source).toContain("git/trees/");
    expect(source).toContain("recursive=1");
  });

  test("a private repository still goes through the API", () => {
    // There is no unauthenticated route to a private file, and a token raises
    // the allowance to five thousand an hour.
    expect(source).toContain("/contents/");
  });

  test("one unreadable file does not fail the whole sync", () => {
    expect(source).toContain("if (content !== undefined) out.push");
  });
});

describe("what Test connection counts", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("pages, not the sidebar files beside them", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      const body = url.includes("/git/trees/")
        ? {
            truncated: false,
            tree: [
              { path: "docs/intro.md", type: "blob", size: 10 },
              { path: "docs/guide/setup.mdx", type: "blob", size: 10 },
              { path: "docs/guide/_category_.json", type: "blob", size: 10 },
            ],
          }
        : { private: false, default_branch: "main", owner: { login: "acme" } };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;

    const check = await testConnection({
      repository: "acme/site",
      branch: "",
      path: "docs",
      token: null,
    });
    expect(check.files).toBe(2);
  });
});

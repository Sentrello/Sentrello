import {
  asBoolean,
  asList,
  asNumber,
  asString,
  parseFrontmatter,
} from "./frontmatter";
import { slug as slugify } from "./render";

/**
 * Turning a repository of markdown into pages and categories.
 *
 * The conventions are the reference's, because they are what somebody
 * documenting a project already knows and what every existing docs folder is
 * already written to:
 *
 *   docs/intro.md                     a page at /intro
 *   docs/guides/install.md            a page at /guides/install, in "Guides"
 *   docs/guides/_category_.json       what that category is called and where
 *   docs/guides/index.md              the category's own page
 *   docs/01-first.md                  ordered first; the prefix is not in the URL
 *
 * Everything here is pure: files in, rows out. What talks to GitHub is
 * elsewhere, so the part with all the rules is testable without a network.
 */

export interface SourceFile {
  /** Path within the docs root, e.g. "guides/install.md". */
  path: string;
  content: string;
}

export interface ImportedPage {
  slug: string;
  title: string;
  sidebarLabel: string | null;
  description: string | null;
  body: string;
  categoryPath: string | null;
  position: number;
  draft: boolean;
  unlisted: boolean;
  tags: string[];
  keywords: string[];
  image: string | null;
  hideTableOfContents: boolean;
  tocMinHeading: number;
  tocMaxHeading: number;
  /** Where it came from, so a resync can report on it. */
  sourcePath: string;
}

export interface ImportedCategory {
  /** Directory path, e.g. "guides/advanced". Used to match pages to it. */
  path: string;
  label: string;
  slug: string;
  parentPath: string | null;
  position: number;
  collapsed: boolean;
  collapsible: boolean;
  linkType: string;
  /**
   * The address of the page this category opens, when it has one.
   *
   * Resolved to a row id by the sync, since a page has no id until it is
   * written. A category and its own index page are one thing to a reader, and
   * showing both — a section called "Guides" beside a page called "Guides" —
   * is the confusion this exists to avoid.
   */
  linkSlug: string | null;
  description: string | null;
}

export interface ImportResult {
  pages: ImportedPage[];
  categories: ImportedCategory[];
  /** Anything the import could not use, for showing on the settings screen. */
  problems: string[];
}

/** `01-getting-started.md` sorts first and is addressed as `getting-started`. */
export function stripNumberPrefix(name: string): {
  position: number | null;
  rest: string;
} {
  const match = name.match(/^(\d+)[-_.\s](.*)$/);
  if (!match?.[1] || match[2] === undefined)
    return { position: null, rest: name };
  return { position: Number.parseInt(match[1], 10), rest: match[2] };
}

const MARKDOWN = /\.mdx?$/i;
/** The names that mean "this file is the directory's own page". */
const INDEX_NAMES = new Set(["index", "readme"]);

/** Title from the first heading, when the frontmatter does not give one. */
export function titleFromBody(body: string): string | undefined {
  for (const line of body.split("\n")) {
    // Read by hand. As a pattern, the lazy text and the three optional tails
    // each try every split of a long run of `#` or spaces.
    if (line[0] !== "#" || line.length < 2 || line[1]?.trim() !== "") continue;
    const text = line.slice(1).trim();
    // A closing run of `#` is decoration, unless it is all there is.
    let end = text.length;
    while (end > 0 && text[end - 1] === "#") end--;
    const title = text.slice(0, end).trimEnd() || text.slice(0, 1);
    // A line break other than the one split on is not part of a heading.
    if (title && !/[\r\u2028\u2029]/.test(title)) return title;
  }
  return undefined;
}

/** A human label from a directory or file name, when nothing else says. */
export function labelFromName(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function parseCategoryFile(
  raw: string,
  dirPath: string,
  problems: string[],
): Partial<ImportedCategory> {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const link = parsed.link as
      | { type?: unknown; description?: unknown }
      | undefined;
    return {
      ...(typeof parsed.label === "string" ? { label: parsed.label } : {}),
      ...(typeof parsed.position === "number"
        ? { position: parsed.position }
        : {}),
      ...(typeof parsed.collapsed === "boolean"
        ? { collapsed: parsed.collapsed }
        : {}),
      ...(typeof parsed.collapsible === "boolean"
        ? { collapsible: parsed.collapsible }
        : {}),
      ...(link && typeof link.type === "string" ? { linkType: link.type } : {}),
      ...(link && typeof link.description === "string"
        ? { description: link.description }
        : {}),
    };
  } catch {
    // A category file that will not parse costs that directory its label, not
    // its pages. Losing a whole section to a stray comma is not a trade worth
    // making, and the problem is reported instead.
    problems.push(
      `${dirPath}/_category_.json is not valid JSON; using defaults`,
    );
    return {};
  }
}

export function importFiles(files: SourceFile[]): ImportResult {
  const problems: string[] = [];
  const pages: ImportedPage[] = [];
  /** Directory path to the address of its own page, where one exists. */
  const indexByDirectory = new Map<string, string>();
  const categoryFiles = new Map<string, string>();
  const directories = new Set<string>();

  for (const file of files) {
    const clean = file.path.replace(/^\/+/, "");
    const parts = clean.split("/");
    const name = parts[parts.length - 1] ?? "";

    if (name === "_category_.json") {
      categoryFiles.set(parts.slice(0, -1).join("/"), file.content);
      continue;
    }
    // Files the reference excludes by convention: a leading underscore means
    // "a partial, not a page".
    if (parts.some((part) => part.startsWith("_"))) continue;
    if (!MARKDOWN.test(name)) continue;

    for (let i = 1; i < parts.length; i++)
      directories.add(parts.slice(0, i).join("/"));
  }

  for (const file of files) {
    const clean = file.path.replace(/^\/+/, "");
    const parts = clean.split("/");
    const name = parts[parts.length - 1] ?? "";
    if (!MARKDOWN.test(name) || parts.some((part) => part.startsWith("_")))
      continue;

    const dirPath = parts.slice(0, -1).join("/");
    const bare = name.replace(MARKDOWN, "");
    const { position: filePosition, rest } = stripNumberPrefix(bare);

    const { data, body, skipped } = parseFrontmatter(file.content);
    for (const line of skipped) {
      problems.push(`${clean}: could not read "${line.trim()}" in the header`);
    }

    // A directory's own page: index.md, readme.md, or a file named after the
    // directory. All three are the reference's conventions and all three are in
    // use in real repositories.
    const dirName = dirPath.split("/").pop() ?? "";
    const isIndex =
      dirPath !== "" &&
      (INDEX_NAMES.has(rest.toLowerCase()) ||
        rest.toLowerCase() === stripNumberPrefix(dirName).rest.toLowerCase());

    const explicit = asString(data.slug);
    const derived = isIndex
      ? dirPath
          .split("/")
          .map((part) => slugify(stripNumberPrefix(part).rest))
          .join("/")
      : [
          ...parts.slice(0, -1).map((p) => slugify(stripNumberPrefix(p).rest)),
          slugify(rest),
        ]
          .filter(Boolean)
          .join("/");
    const address = (explicit ?? derived).replace(/^\/+|\/+$/g, "");

    if (address === "") {
      problems.push(`${clean}: has no address and was skipped`);
      continue;
    }

    const title =
      asString(data.title) ?? titleFromBody(body) ?? labelFromName(rest);

    pages.push({
      slug: address,
      title,
      sidebarLabel: asString(data.sidebar_label) ?? null,
      description: asString(data.description) ?? null,
      body,
      categoryPath: isIndex
        ? dirPath.split("/").slice(0, -1).join("/") || null
        : dirPath || null,
      position: asNumber(data.sidebar_position) ?? filePosition ?? 0,
      draft: asBoolean(data.draft) ?? false,
      unlisted: asBoolean(data.unlisted) ?? false,
      tags: asList(data.tags),
      keywords: asList(data.keywords),
      image: asString(data.image) ?? null,
      hideTableOfContents: asBoolean(data.hide_table_of_contents) ?? false,
      tocMinHeading: asNumber(data.toc_min_heading_level) ?? 2,
      tocMaxHeading: asNumber(data.toc_max_heading_level) ?? 3,
      sourcePath: clean,
    });

    if (isIndex) indexByDirectory.set(dirPath, address);
  }

  const categories: ImportedCategory[] = [...directories].sort().map((path) => {
    const parts = path.split("/");
    const name = parts[parts.length - 1] ?? "";
    const { position, rest } = stripNumberPrefix(name);
    const parent = parts.slice(0, -1).join("/");
    const fromFile = categoryFiles.has(path)
      ? parseCategoryFile(categoryFiles.get(path) ?? "", path, problems)
      : {};
    const index = indexByDirectory.get(path);
    // A directory with an index page opens that page, unless the category file
    // says otherwise. That is the reference's own default, and it is what stops
    // a section and its index appearing as two separate entries.
    const linkType = fromFile.linkType ?? (index ? "doc" : "none");
    return {
      path,
      label: fromFile.label ?? labelFromName(rest),
      slug: slugify(rest),
      parentPath: parent === "" ? null : parent,
      position: fromFile.position ?? position ?? 0,
      collapsed: fromFile.collapsed ?? true,
      collapsible: fromFile.collapsible ?? true,
      linkType,
      linkSlug: linkType === "doc" ? (index ?? null) : null,
      description: fromFile.description ?? null,
    };
  });

  // Two files claiming one address. Whichever wins, a link somebody has
  // already sent points at the wrong page half the time — so neither wins
  // silently.
  const byAddress = new Map<string, string[]>();
  for (const page of pages) {
    byAddress.set(page.slug, [
      ...(byAddress.get(page.slug) ?? []),
      page.sourcePath,
    ]);
  }
  for (const [address, sources] of byAddress) {
    if (sources.length > 1) {
      problems.push(`${sources.join(" and ")} both claim /${address}`);
    }
  }

  return { pages, categories, problems };
}

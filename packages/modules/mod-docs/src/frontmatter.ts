/**
 * The block at the top of a documentation file.
 *
 * A deliberately small YAML subset, not a YAML parser.
 *
 * What appears here is a flat map of scalars and lists of scalars — a title, a
 * position, some tags. That is what the reference documents and what people
 * actually write. Full YAML brings anchors, aliases, merge keys and a
 * type-resolution table, and parsing it means either a dependency whose
 * surface is far larger than the need or a hand-rolled version of the same
 * thing, which is worse.
 *
 * So: this understands `key: value`, quoted strings, numbers, booleans, inline
 * `[a, b]` lists and `- item` block lists, and nothing else. Anything it does
 * not understand is skipped rather than guessed at, and the page still
 * imports — a file with an odd line in its header should lose that line, never
 * the page.
 */

export type FrontmatterValue = string | number | boolean | string[];

export interface Parsed {
  data: Record<string, FrontmatterValue>;
  /** Everything after the closing fence. */
  body: string;
  /** Lines the parser did not understand, so a sync can report them. */
  skipped: string[];
}

const unquote = (raw: string): string => {
  const value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
    (value.startsWith("'") && value.endsWith("'") && value.length > 1)
  ) {
    return value.slice(1, -1);
  }
  return value;
};

function scalar(raw: string): FrontmatterValue {
  const value = raw.trim();
  if (value === "true") return true;
  if (value === "false") return false;
  // Only a plain number. Not "1.2.3", not "007" — a version string that
  // silently became 1.2 would be worse than leaving it alone.
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return unquote(value);
}

export function parseFrontmatter(source: string): Parsed {
  const normalised = source.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  if (!normalised.startsWith("---\n")) {
    return { data: {}, body: normalised, skipped: [] };
  }
  const end = normalised.indexOf("\n---", 3);
  if (end === -1) {
    // An unterminated block is not frontmatter. Treating the rest of the file
    // as a header would silently publish an empty page.
    return { data: {}, body: normalised, skipped: [] };
  }

  const header = normalised.slice(4, end);
  const body = normalised.slice(end + 4).replace(/^\n/, "");
  const data: Record<string, FrontmatterValue> = {};
  const skipped: string[] = [];

  let listKey: string | null = null;
  for (const line of header.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;

    const item = line.match(/^\s*-\s+(.*)$/);
    if (item?.[1] !== undefined) {
      if (!listKey) {
        skipped.push(line);
        continue;
      }
      const existing = data[listKey];
      const value = unquote(item[1]);
      data[listKey] = Array.isArray(existing) ? [...existing, value] : [value];
      continue;
    }

    const pair = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!pair?.[1]) {
      skipped.push(line);
      listKey = null;
      continue;
    }
    const [, key, rest = ""] = pair;

    if (rest.trim() === "") {
      // A key with nothing after it opens a block list. If nothing follows it
      // becomes an empty list, which is what an empty `tags:` means.
      listKey = key;
      data[key] = [];
      continue;
    }
    listKey = null;

    const inline = rest.trim();
    if (inline.startsWith("[") && inline.endsWith("]")) {
      data[key] = inline
        .slice(1, -1)
        .split(",")
        .map((part) => unquote(part))
        .filter((part) => part !== "");
      continue;
    }
    data[key] = scalar(inline);
  }

  return { data, body, skipped };
}

/** Reading one value with a type, since everything above may be anything. */
export const asString = (
  v: FrontmatterValue | undefined,
): string | undefined =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;

export const asNumber = (
  v: FrontmatterValue | undefined,
): number | undefined =>
  typeof v === "number"
    ? v
    : typeof v === "string" && /^-?\d+$/.test(v)
      ? Number(v)
      : undefined;

export const asBoolean = (
  v: FrontmatterValue | undefined,
): boolean | undefined =>
  typeof v === "boolean"
    ? v
    : v === "true"
      ? true
      : v === "false"
        ? false
        : undefined;

export const asList = (v: FrontmatterValue | undefined): string[] =>
  Array.isArray(v) ? v : typeof v === "string" && v !== "" ? [v] : [];

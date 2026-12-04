import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles } from "@sentrello/module-sdk";

/**
 * The published page names every list in this repository that has column
 * choice.
 *
 * "Working a list" tells a customer, by name, which tables let them choose
 * their columns. It is written by hand in Core and it has been wrong twice —
 * two lists gained the control and the page stayed as it was, and nobody found
 * out from the product. A sentence that lists things is a sentence that goes
 * stale silently.
 *
 * So adding a list fails here until the page says so: `COLUMN_LISTS` names
 * what each key is called in prose, every `useColumns` key in these modules
 * has to be in it, and every name in it has to be in the page's Columns row.
 * Core and Pro keep the same test over the same page, because the page is one
 * page and a public repository cannot read a private one.
 */
const core = join(import.meta.dir, "..", "..");
const PAGE = join(core, "docs/site/02-core/lists.md");

/** This repository's keys, and the word the page uses for each. */
const COLUMN_LISTS: Record<string, string> = {
  bills: "bills",
  projects: "jobs",
  documents: "documents",
  "documents-activity": "document activity",
  "docs-pages": "documentation pages",
  links: "short links",
  "newsletter-subscribers": "subscribers",
  "scheduling-bookings": "bookings",
  "seo-keywords": "keywords",
  "shop-customers": "customers",
  "shop-orders": "orders",
  "shop-products": "products",
  "shop-stock": "stock",
  "shop-stock-moves": "stock movements",
  subscriptions: "subscribers",
  "subscriptions-dunning": "payment trouble",
};

const packagesDir = join(import.meta.dir, "..", "modules");

function keysInUse(): string[] {
  const found = new Set<string>();
  for (const module of readdirSync(packagesDir)) {
    const dir = join(packagesDir, module, "ui/src");
    if (!existsSync(dir)) continue;
    for (const file of sourceFiles(dir, [".tsx"])) {
      for (const call of readFileSync(file, "utf8").matchAll(
        /useColumns\(\s*["'`]([a-z0-9][a-z0-9:_-]*)["'`]/g,
      )) {
        found.add(call[1] as string);
      }
    }
  }
  return [...found].sort();
}

test("every list with column choice is named on the page that promises it", () => {
  const keys = keysInUse();
  expect(keys.length).toBeGreaterThan(0);
  expect(keys).toEqual(Object.keys(COLUMN_LISTS).sort());

  if (!existsSync(PAGE)) {
    console.log(
      "documented-lists: no Core checkout beside this one — the page cannot be read, so only the keys were checked.",
    );
    return;
  }

  const row = readFileSync(PAGE, "utf8")
    .split("\n")
    .find((line) => line.startsWith("| **Columns**"));
  expect(row).toBeString();
  for (const name of Object.values(COLUMN_LISTS)) {
    expect(row).toContain(name);
  }
});

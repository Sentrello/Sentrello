import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CATEGORIES,
  CATEGORY_LABELS,
  type Category,
  categoryLabel,
  isCategory,
} from "./categories";

/**
 * The stored value and the word on screen are two different things here, and
 * this is the file that keeps them that way.
 *
 * A document's category is a column, filled in on every row a customer has
 * uploaded since the module shipped. The Kind dropdown used to render that
 * value as its own option text, so the one British spelling in the module —
 * `licence` — was printed on a screen whose neighbours say "Color" and
 * "Organization". Americanising the data instead would have meant a migration
 * to rewrite rows for a spelling, so the label moved and the data did not.
 *
 * Which leaves an obvious trap for the next person: "the label map is
 * pointless, just spell the value right". It is not pointless, and the two
 * assertions below are the reason — one pins the stored value, the other pins
 * the label.
 */
test("the stored values are data, and licence is still spelled licence", () => {
  expect([...CATEGORIES]).toEqual([
    "insurance",
    "certificate",
    "licence",
    "contract",
    "other",
  ]);
  // What the upload route accepts, which is the column's contents.
  expect(isCategory("licence")).toBe(true);
  expect(isCategory("license")).toBe(false);
});

test("what a reader is shown is American, for every category", () => {
  expect(CATEGORY_LABELS.licence).toBe("License");
  for (const c of CATEGORIES) {
    const label = CATEGORY_LABELS[c];
    expect(label).toBeTruthy();
    expect(label).not.toMatch(/licence|colour|organis|centre|catalogue/i);
    // A label is a label: capitalised, and never the raw column value.
    expect(label[0]).toBe((label[0] as string).toUpperCase());
  }
});

test("a category nothing here knows is shown as it arrived", () => {
  // Rows come back from the API typed `string`, and a blank screen is worse
  // than an unfamiliar word.
  expect(categoryLabel("licence")).toBe("License");
  expect(categoryLabel("passport")).toBe("passport");
  expect(categoryLabel("")).toBe("");
});

/**
 * And the screen itself, because the map only helps where it is used.
 *
 * The option's `value` has to stay the stored string — that is what the form
 * posts — while its text comes from the map. A browser is not needed to see
 * which of the two is in there, and the module has no DOM test harness.
 */
test("the Kind dropdown posts the stored value and prints the label", () => {
  const screen = readFileSync(
    join(import.meta.dir, "..", "ui", "src", "index.tsx"),
    "utf8",
  );
  expect(screen).toContain("<option key={c} value={c}>");
  expect(screen).toContain("{CATEGORY_LABELS[c]}");
  // The raw value rendered as text is the bug this test exists for, in the
  // dropdown and in the two tables that list a document's kind.
  expect(screen).not.toContain("{d.category}");
  expect(screen).toContain("{categoryLabel(d.category)}");
});

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * No screen reads a typed figure as a float.
 *
 * `parseFloat("1,50")` is 1 and `Number("1,50")` is not a number at all,
 * which a route then stores as nothing. Between them an invoice line, a
 * journal, an expense, a refund and a till's counted cash each saved a figure
 * nobody typed. `money.read`, `money.toCents` and `money.problem` read what
 * was typed, in the business's own notation, or say why they cannot; an
 * `Input` given `figure=` says it under the box.
 *
 * This reads every screen, Core's and each module's, and fails on the three
 * shapes that fault took:
 *
 *   parseFloat(...)                    anywhere
 *   Number(x) * 100 (or 1000, 10_000)  a float scaled into cents or a rate
 *   Math.round(Number(x)...)           the same, rounded
 *
 * A whole count read with a bare `Number()` is none of these and is left
 * alone. What is listed below is a line that has the shape and is not a
 * typed figure, with the reason it is not.
 */
const ROOT = join(import.meta.dir, "../../../..");
// Core's modules draw their screens in the web app; only these have a `ui`.
const TREES = ["apps/web/src", "packages/modules"];

const ALLOWED: Record<string, string> = {
  // "path: the line, trimmed": "why it is not a typed figure"
  'apps/web/src/lib/money.ts: Number(whole || "0") * 10 ** places + Number(cents.padEnd(places, "0"));':
    "the strict reader itself: both halves are digits only by then, so this is whole-number arithmetic",
};

const SHAPES = [
  /parseFloat\s*\(/,
  /Number\([^()]*\)\s*(\|\|\s*[\d_]+\s*\))?\s*\*\s*1[0_]*0\b/,
  /Math\.round\(\s*\(?\s*Number\(/,
];

function screens(dir: string, under: boolean): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") return [];
      // A module's screens are its `ui` folder; all of the web app is one.
      return screens(path, under || entry.name === "ui");
    }
    return under && /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)
      ? [path]
      : [];
  });
}

function findings(): string[] {
  const found: string[] = [];
  for (const tree of TREES) {
    for (const file of screens(join(ROOT, tree), tree === "apps/web/src")) {
      const lines = readFileSync(file, "utf8").split("\n");
      for (const raw of lines) {
        const line = raw.trim();
        // Prose about the fault is not the fault.
        if (/^(\/\/|\*|\/\*)/.test(line)) continue;
        if (SHAPES.some((shape) => shape.test(line))) {
          found.push(`${relative(ROOT, file)}: ${line}`);
        }
      }
    }
  }
  return found;
}

test("no screen turns typed text into a figure with a float", () => {
  const unexplained = findings().filter((hit) => !(hit in ALLOWED));
  expect(unexplained).toEqual([]);
});

test("the guard reads every tree it names, and nothing is excused twice", () => {
  // A walk that found no files would pass over anything.
  for (const tree of TREES) {
    expect(
      screens(join(ROOT, tree), tree === "apps/web/src").length,
    ).toBeGreaterThan(0);
  }
  const hits = new Set(findings());
  expect(Object.keys(ALLOWED).filter((entry) => !hits.has(entry))).toEqual([]);
});

test("each shape the fault took is one the guard knows", () => {
  const caught = (line: string) => SHAPES.some((shape) => shape.test(line));
  expect(caught("const n = Number.parseFloat(typed);")).toBe(true);
  expect(caught('amountCents: Math.round(Number(amount || "0") * 100),')).toBe(
    true,
  );
  expect(caught("ratePpm: Number(percent) * 10_000,")).toBe(true);
  expect(caught("const bp = (Number(value) || 0) * 100;")).toBe(true);
  expect(caught("hours: Math.round(Number(typed)),")).toBe(true);
  // A whole count, a server figure and an integer rescaled are not it.
  expect(caught("seats: Number(seats) || 1,")).toBe(false);
  expect(caught("ratePpm: tax.ratePpm ?? tax.rateBp * 100,")).toBe(false);
  expect(caught("amountCents: money.toCents(amount),")).toBe(false);
});

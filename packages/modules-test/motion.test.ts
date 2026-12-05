import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Nothing in a module screen moves without asking first.
 *
 * Somebody who has told their machine they want less movement gets it from
 * the host — the navigation panel, the caret and the charts all honour
 * `prefers-reduced-motion` since 26 September 2026. A module's own screens
 * are rendered into that same page and carry their own classes, so a
 * `transition` added here would be motion the preference never reaches.
 *
 * There are none today. This is here so that stays true: the host's own
 * guard cannot see this repository, and the fix is one variant.
 */
const MOTION =
  /\b(?:transition(?:-\[[^\]]*\]|-[a-z]+)?|animate-(?!none)[a-z-]+)\b/;
const CLASSNAME = /className=(?:"([^"]*)"|\{`([^`]*)`\})/g;

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.tsx?$/.test(name) && !name.includes(".test.")) out.push(path);
  }
  return out;
}

test("a moving thing says what to do when movement is unwanted", () => {
  const root = join(import.meta.dir, "..", "modules");
  const unguarded: string[] = [];
  for (const path of sources(root)) {
    const text = readFileSync(path, "utf8");
    for (const [i, line] of text.split("\n").entries()) {
      for (const attr of line.matchAll(CLASSNAME)) {
        const classes = attr[1] ?? attr[2] ?? "";
        if (MOTION.test(classes) && !classes.includes("motion-reduce:")) {
          unguarded.push(`${path.slice(root.length + 1)}:${i + 1}`);
        }
      }
    }
  }
  expect(
    unguarded,
    `these animate whatever the reader asked for — add motion-reduce:transition-none:\n    ${unguarded.join("\n    ")}`,
  ).toEqual([]);
});

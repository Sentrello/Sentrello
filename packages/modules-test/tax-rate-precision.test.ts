import { expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { MOD } from "./families";

/**
 * No screen reads a tax rate in basis points alone.
 *
 * Rates are integer millionths, because basis points cannot hold Quebec's
 * 9.975%: the row stores 99,750 millionths and the deprecated column rounds
 * to 998 basis points. A screen reading that column on its own offers
 * "QST (9.98%)" for a tax charged at 9.975% — a wrong number on a control
 * somebody picks from, in the one market the finer unit exists for.
 *
 * The rule from the money notes is `ratePpm ?? rateBp × 100`, everywhere. It
 * held in Core and in Pro and was broken in one module's screen, which is
 * exactly the shape a guard is for.
 */
function screens(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith("."))
      continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) screens(path, out);
    else if (/\.tsx?$/.test(entry) && !/\.test\./.test(entry)) out.push(path);
  }
  return out;
}

test("every screen reads the exact rate, not the rounded one", () => {
  const offenders: string[] = [];

  // The `mod-*` family: see `families.ts` for why a guard here names one.
  for (const file of MOD.flatMap((dir) => screens(dir))) {
    const source = readFileSync(file, "utf8");
    for (const [index, line] of source.split("\n").entries()) {
      // A comment explaining the rule is not a reading of it.
      if (/^\s*(\*|\/\/)/.test(line)) continue;
      if (!/\brate(Bp|BasisPoints)\b/.test(line)) continue;
      /*
       * The safe shapes: paired with the millionths column on the same line,
       * or being written rather than read.
       */
      if (/ratePpm/.test(line)) continue;
      if (/rateBp\s*[:=]\s/.test(line) && !/rateBp\s*\/\s/.test(line)) continue;
      offenders.push(
        `${file.split("/packages/")[1]}:${index + 1}: ${line.trim()}`,
      );
    }
  }

  expect(offenders).toEqual([]);
});

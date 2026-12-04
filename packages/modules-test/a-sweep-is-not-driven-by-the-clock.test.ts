import { expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * A test must not drive an hour-gated sweep from the wall clock.
 *
 * Dunning holds its letter and its card attempt until eight in the morning where
 * the business is, and the documents module holds an expiry notice until seven —
 * both correct, and both mean the hour on the clock decides whether anything
 * happens at all. A test that passes `new Date()` is therefore green all
 * afternoon and red between midnight and the gate.
 *
 * Which is not hypothetical. `autopay.test.ts` passed `new Date()` to thirteen
 * runs and to the `daysOn(3)` that drives the retry, and it failed the first time
 * anything ran after midnight — while a release walk was queued. `dunning.test.ts`
 * had the `businessMorning()` helper from the day the gate was added; this was the
 * other half of the same module, and nothing pointed that out.
 *
 * The named list is the gated sweeps. If a new one is added without being listed
 * here, this guard says nothing — so the sweep below also counts the gates in the
 * source and fails when there are more of them than this file knows about.
 */
const GATED = ["runDunning", "runAutopay", "sendExpiryNotices"] as const;

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith("."))
      continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.tsx?$/.test(entry)) out.push(path);
  }
  return out;
}

const ROOT = join(import.meta.dir, "..", "..");
const ALL = sources(join(ROOT, "packages", "modules"));

test("no test drives a gated sweep from the clock", () => {
  const tests = ALL.filter((f) => /\.test\.tsx?$/.test(f));
  // An empty corpus would pass, which is the one way a sweep like this lies.
  expect(tests.length).toBeGreaterThan(50);

  const found: string[] = [];
  for (const file of tests) {
    if (file === import.meta.path) continue;
    const source = readFileSync(file, "utf8");
    for (const name of GATED) {
      // `new Date()` with nothing in it is the clock. `new Date("2026-06-01…")`
      // is a decision somebody made, and fine.
      const call = new RegExp(`\\b${name}\\(\\s*new Date\\(\\s*\\)`);
      if (call.test(source)) {
        found.push(`${file.slice(ROOT.length + 1)} calls ${name}(new Date())`);
      }
    }
  }
  expect(found.join("\n"), found.join("\n")).toBe("");
});

/**
 * And the list above is the whole list.
 *
 * A guard that names what it checks goes stale the moment somebody adds a fourth
 * gate, silently, which is the failure mode this project has written down more
 * than once. So the gates are counted in the source: one more than this file
 * knows about and the count no longer matches.
 */
test("every hour-gated sweep in the repo is named above", () => {
  const gates = ALL.filter((f) => !/\.test\.tsx?$/.test(f)).filter((f) =>
    /_FROM_HOUR\b/.test(
      readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""),
    ),
  );
  // Two files carry a gate today: dunning and the documents expiry notices.
  expect(gates.map((f) => f.slice(ROOT.length + 1)).sort()).toEqual([
    "packages/modules/mod-documents/src/expiry-notices.ts",
    "packages/modules/mod-subscriptions/src/dunning.ts",
  ]);
});

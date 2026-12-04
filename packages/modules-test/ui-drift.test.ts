import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles } from "@sentrello/module-sdk";
import { findStaleInvalidations } from "@sentrello/module-sdk/list-invalidation";
import * as uiDrift from "@sentrello/module-sdk/ui-drift";
import { packageNames } from "./modules";

/**
 * Every scanner Core has, over every screen this repository ships.
 *
 * There were nine copies of this file, one per module, and they had drifted
 * into three different tests wearing one name. Seven modules ran the
 * hand-rolled-UI scan, the POS ran only the contrast one, Subscriptions ran
 * only the contrast one — and *none of the nine* ran `findUnpagedList` or
 * `findDroppedNotice`, the two Core wrote on the day it found the same defect
 * three times. A guard is adopted by being imported, so a guard that has to be
 * imported nine times is adopted when somebody remembers, which on that day
 * was never.
 *
 * So the scanner list is not written down. It is read off the SDK module:
 * every export named `find…` that takes a source and answers with findings.
 * Core adding one tomorrow means it runs here tomorrow, against every module,
 * with nobody editing this file — which is the only arrangement that survives
 * the thing that went wrong.
 *
 * `findStaleInvalidations` is the one exception and has its own test below: it
 * takes the module's files as a set rather than one source, because a mutation
 * and the list it invalidates are not always written in the same file.
 *
 * The modules are read from disk for the same reason. A ninth package appeared
 * — the POS — and eight hand-kept lists did not notice.
 */
const root = join(import.meta.dir, "..", "modules");

/**
 * Everything a module draws, in the three populations the SDK names.
 *
 * `react` is the module's UI bundle: components the host renders, where Core's
 * stylesheet is already on the page and every primitive is an import away.
 *
 * `styles` is the stylesheet beside them. The walk took `.tsx` alone, and every
 * module here ships an `index.css` — nine files, none of them ever scanned. The
 * one that mattered was the POS bottom sheet, lifting with a literal black
 * shadow in a file no guard was pointed at, which is the exact defect
 * `findUnthemedElevation` exists to find. Only two of the ten were ever in
 * reach of the walk as it stood.
 *
 * `page` is what the module writes for somebody else's browser: a published
 * docs site, a storefront, a booking embed, a link gate. Server-side source,
 * emitting HTML and CSS as strings, never imported by the SPA — so `src/` was
 * outside the walk altogether, and seven of the day's ten elevation findings
 * lived there — a published docs site lifting four surfaces with a shadow its
 * own dark theme cannot show. A standalone page cannot reach Core's tokens, but
 * most of these have a light and a dark theme of their own, which is the whole
 * reason the elevation rule exists; having its own palette is a reason to
 * define both halves locally, not a reason to be exempt.
 *
 * Classifying the files is the half this repository can answer. Which scanners
 * each kind is under is the half the SDK answers, below.
 */
const filesUnder = (name: string, sub: string[], extensions: string[]) => {
  const dir = join(root, name, ...sub);
  return existsSync(dir) ? sourceFiles(dir, extensions) : [];
};

const byKind = (sub: string[], extensions: string[]) =>
  new Map<string, string[]>(
    packageNames().flatMap((name) => {
      const files = filesUnder(name, sub, extensions);
      return files.length ? [[name, files] as [string, string[]]] : [];
    }),
  );

const SCREENS = byKind(["ui", "src"], [".tsx"]);
const STYLESHEETS = byKind(["ui", "src"], [".css"]);

const PAGES = byKind(["src"], [".ts"]);

/**
 * Which rulebook each population is under — asked, not answered here.
 *
 * `scannersFor` discovers the same way this file always did, every `find…`
 * export off the SDK module, so a scanner Core writes tomorrow runs here
 * tomorrow against every module with nobody editing this. What it adds is the
 * scope, declared on the scanner itself in the only place that knows what a
 * scanner is about.
 *
 * This replaces an exception kept here: `findHandRolledUi` was skipped over
 * pages, because it asks a server-rendered string to import `SectionHeading`
 * and `ui.Tabs`, and the twelve it reported were bare `<h2>` in documents that
 * style `h2` in their own stylesheet. The right answer, written down in the
 * wrong repository — a hand-kept fact about a scanner defined elsewhere, which
 * is the shape behind most of this week's defects. It is now `declareScope`d at
 * the source and the list here is gone.
 *
 * A scanner that declares nothing throws and names itself rather than being
 * skipped in silence, which is the property the test below holds on to: the
 * failure this whole file was written after was a guard that was fine, pointed
 * at the wrong source, with nothing saying so.
 */
const POPULATIONS: [string, Map<string, string[]>, uiDrift.SourceKind][] = [
  ["screens", SCREENS, "react"],
  ["stylesheets", STYLESHEETS, "styles"],
  ["pages", PAGES, "page"],
];

test("there are modules, populations and scanners to check", () => {
  // Any of these matching nothing would pass every assertion below it.
  for (const [where, set, kind] of POPULATIONS) {
    expect(`${where}: ${set.size}`).toBe(`${where}: ${packageNames().length}`);
    // Named rather than counted: a module whose screens moved somewhere this
    // walk cannot see is silently exempt, which is how the POS came to be the
    // one package `tsc -b` never opened.
    expect(packageNames().filter((name) => !set.has(name))).toEqual([]);
    expect(
      uiDrift.scannersFor(uiDrift, kind).map(([name]) => name).length,
    ).toBeGreaterThan(1);
  }
  // Every scanner the SDK has reaches at least one population. One that
  // reaches none is declared for a kind this repository does not classify,
  // which is the silent skip in its other disguise.
  expect(
    uiDrift.SOURCE_KINDS.filter(
      (kind) => !POPULATIONS.some(([, , k]) => k === kind),
    ),
  ).toEqual([]);
});

/**
 * An undeclared scanner is loud here, not skipped.
 *
 * The whole arrangement rests on it. Discovery means Core can add a scanner
 * and it runs here unedited; the cost of discovery is that a scanner nobody
 * has thought about could arrive scoped to nothing and run nowhere, green.
 * Core made that throw and name itself — this asserts the throw crosses the
 * repository boundary, because the defect being guarded against is a scanner
 * that silently does not run.
 */
test("a scanner that does not say what it applies to fails here, by name", () => {
  expect(() =>
    uiDrift.scannersFor(
      { findSomethingCoreAddedToday: (_: string) => [] },
      "react",
    ),
  ).toThrow(/findSomethingCoreAddedToday does not declare what source/);
});

/**
 * Drift this repository has and has not paid off yet, asserted exactly.
 *
 * A ratchet both ways: a new one fails on the day it is written, and fixing
 * one without deleting its line fails just as loudly. Counted rather than
 * numbered by line, because a line number changes every time anything above
 * it does, and a ledger that goes stale on an unrelated edit is a ledger
 * people start deleting lines from to get green.
 *
 * Both entries below are the same debt: screens written before the shared
 * primitives could be reached from a module. They are drift, not defects —
 * every one of them draws. The defect the scanners found on adoption was in
 * neither list: Subscriptions' customer picker fetched `/api/contacts` whole,
 * which is fixed rather than recorded.
 */
const KNOWN: Record<string, string[]> = {
  /*
   * The two hand-rolled tab strips are gone: the four tabs became four pages
   * in the sidebar on 2026-09-20, which is what the sidebar was for. Left as
   * an empty entry rather than deleted, so the next tab strip somebody
   * builds by hand shows up as an addition to a ledger rather than as a new
   * key nobody notices.
   */
  "mod-subscriptions screens: findHandRolledUi": [],
};

/** `3× the thing said`, so the ledger survives an edit higher up the file. */
function tally(says: string[]): string[] {
  const counts = new Map<string, number>();
  for (const say of says) counts.set(say, (counts.get(say) ?? 0) + 1);
  return [...counts].map(([say, n]) => `${n}× ${say}`).sort();
}

for (const [where, set, kind] of POPULATIONS) {
  for (const [scanner, find] of uiDrift.scannersFor(uiDrift, kind)) {
    for (const [name, files] of set) {
      const key = `${name} ${where}: ${scanner}`;
      test(key, () => {
        const said = files.flatMap((file) =>
          find(readFileSync(file, "utf8")).map(({ say }) => say),
        );
        expect(tally(said)).toEqual(KNOWN[key] ?? []);
      });
    }
  }
}

/**
 * The module's screens as a set, not one file at a time — a resource and the
 * mutation that invalidates it are not always written in the same file, and a
 * per-file scan cannot see that.
 */
for (const [name, files] of SCREENS) {
  test(`${name}: no invalidation has a key that cannot match what it targets`, () => {
    const findings = findStaleInvalidations(
      files.map((path) => ({ path, source: readFileSync(path, "utf8") })),
    );
    expect(
      findings.map((f) => `${f.file.split("/ui/src/")[1]}:${f.line}: ${f.say}`),
    ).toEqual([]);
  });
}

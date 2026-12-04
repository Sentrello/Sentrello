import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles } from "@sentrello/module-sdk";
import { findStaleInvalidations } from "@sentrello/module-sdk/list-invalidation";
import * as uiDrift from "@sentrello/module-sdk/ui-drift";

/**
 * Every scanner Core has, over everything this repository draws.
 *
 * There were three copies of this file, one per bundle, and each named the
 * scanners it wanted in an import. That is the arrangement that has cost real
 * defects everywhere it has been tried: the modules repository had nine copies
 * of the same idea which had drifted into three different tests wearing one
 * name — seven ran one scanner, two ran only another, and none of the nine ran
 * the two newest, so the check written to catch a dropped "showing 12 of
 * 6,000" notice was running nowhere. It found a sixth customer picker the
 * moment it did run. A guard adopted by being imported is adopted when
 * somebody remembers.
 *
 * So nothing here names a scanner. `scannersFor` reads them off the SDK module
 * and Core adding one tomorrow runs here tomorrow, unedited. One exported in a
 * shape this cannot call throws and names itself rather than being skipped.
 *
 * Repo-wide and living in `pro-core/src` for the same reason `no-scratch-files`
 * and `licence` do: it is the one package in the project graph every check can
 * be hung from, and one file cannot drift from itself.
 *
 * `findStaleInvalidations` is the exception and has its own test below. It
 * reads a bundle's files as a set rather than one source, because a mutation
 * and the list it invalidates are not always written in the same file.
 */
const PACKAGES = join(import.meta.dir, "..", "..");

const bundles = readdirSync(PACKAGES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith("pro-"))
  .map((entry) => entry.name)
  .sort();

const filesUnder = (bundle: string, sub: string[], extensions: string[]) => {
  const dir = join(PACKAGES, bundle, ...sub);
  return existsSync(dir) ? sourceFiles(dir, extensions) : [];
};

/**
 * The three populations this repository has, and which rulebook each is under.
 *
 * Which scanners apply is the SDK's answer, not this file's — `scannersFor`
 * reads the scope each scanner declares on itself. A repository keeping its
 * own list of exceptions to scanners defined elsewhere is the thing that goes
 * stale; asking "which of yours apply to server-rendered output?" is not.
 *
 * `react` is `ui/src/*.tsx`: screens the host renders inside the app, with
 * Core's stylesheet already on the page and every primitive an import away.
 *
 * `styles` is `ui/src/*.css`, the utility pass each bundle ships beside its
 * screens. Three files, and no walk here had ever read one — the same gap that
 * left nine module stylesheets unscanned, one of which held the black shadow
 * the elevation rule was written for. `ui/index.css` is the build's output and
 * is not in the repository, so the source is the only thing worth reading.
 *
 * `page` is `src/*.ts`: the server half, which includes the documents these
 * bundles write for somebody else's browser — the emailed statement and the
 * shared project plan, both whole HTML files assembled as strings, with their
 * own `<style>` block and no access to Core's tokens. Neither had ever been
 * read by a drift scan of any kind. Having its own palette is a reason for a
 * standalone page to define both themes locally, not a reason to be exempt.
 */
const POPULATIONS: [uiDrift.SourceKind, string[], string[]][] = [
  ["react", ["ui", "src"], [".tsx"]],
  ["styles", ["ui", "src"], [".css"]],
  ["page", ["src"], [".ts"]],
];

const population = (bundle: string, kind: uiDrift.SourceKind) => {
  const found = POPULATIONS.find(([k]) => k === kind);
  return found ? filesUnder(bundle, found[1], found[2]) : [];
};

test("there are bundles, screens, stylesheets, pages and scanners to check", () => {
  // Any of these matching nothing would pass every assertion below it.
  expect(bundles).toEqual(["pro-accounting", "pro-core", "pro-projects"]);
  for (const bundle of bundles) {
    for (const [kind] of POPULATIONS) {
      expect([bundle, kind, population(bundle, kind).length > 0]).toEqual([
        bundle,
        kind,
        true,
      ]);
      expect([kind, uiDrift.scannersFor(uiDrift, kind).length > 0]).toEqual([
        kind,
        true,
      ]);
    }
  }
  // A rename in the SDK that left nothing matching would pass this silently.
  expect(
    Object.keys(uiDrift).filter((name) => name.startsWith("find")).length,
  ).toBeGreaterThan(3);
});

test("no screen, stylesheet or page in this repository drifts from what the SDK asks of a module", () => {
  const found: string[] = [];
  for (const bundle of bundles) {
    for (const [kind] of POPULATIONS) {
      const files = population(bundle, kind);
      for (const [name, scan] of uiDrift.scannersFor(uiDrift, kind)) {
        for (const path of files) {
          for (const { line, say } of scan(readFileSync(path, "utf8"))) {
            found.push(
              `${kind} ${name} — ${path.slice(PACKAGES.length + 1)}:${line}: ${say}`,
            );
          }
        }
      }
    }
  }
  expect(found).toEqual([]);
});

/**
 * The React-only scanner is kept off the server-rendered pages.
 *
 * `findHandRolledUi` ends every finding in an import — "use `SectionHeading`",
 * "use `ui.Tabs`" — and the statement and the shared plan are strings of HTML
 * that have no way to take one. It has nothing to say about either today, so
 * this is not the demonstration Core can give; it is the ratchet. Widening
 * that scanner's scope upstream fails here, with the reason attached, rather
 * than quietly filing bare `<h2>` in a standalone document — correct there,
 * impossible in the app — onto the ledger above until the ledger stops being
 * read.
 */
test("a scanner that needs React is not run over server-rendered pages", () => {
  expect(uiDrift.scopeOf("findHandRolledUi", uiDrift.findHandRolledUi)).toEqual(
    ["react"],
  );
  expect(
    uiDrift.scannersFor(uiDrift, "page").map(([name]) => name),
  ).not.toContain("findHandRolledUi");
});

/**
 * A scanner that forgot to say what it is for stops this repository rather
 * than being silently skipped in it.
 *
 * The whole point of moving the scope onto the function is that the failure
 * runs the safe way. Proven, not assumed: an undeclared scanner reaching the
 * SDK would otherwise be a scanner nothing here runs, which is precisely the
 * silence this file replaced.
 */
test("a scanner that declares no scope is named, not skipped", () => {
  const undeclared = (_source: string) => [];
  expect(() =>
    uiDrift.scannersFor({ findNothing: undeclared }, "react"),
  ).toThrow(/findNothing does not declare what source it applies to/);
});

/**
 * Each bundle's screens as a set, not one file at a time — a resource and the
 * mutation that invalidates it are not always written in the same file, and a
 * per-file scan cannot see that.
 */
for (const bundle of bundles) {
  test(`${bundle}: no invalidation has a key that cannot match what it targets`, () => {
    const findings = findStaleInvalidations(
      population(bundle, "react").map((path) => ({
        path,
        source: readFileSync(path, "utf8"),
      })),
    );
    expect(
      findings.map(
        (f) => `${f.file.slice(PACKAGES.length + 1)}:${f.line}: ${f.say}`,
      ),
    ).toEqual([]);
  });
}

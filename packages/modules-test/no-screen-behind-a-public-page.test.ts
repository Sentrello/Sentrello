import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * No admin screen sits at a path the server serves to the public.
 *
 * A module that hosts public pages registers a prefix for them — `/shop` for
 * the storefront, `/docs` for published documentation — and the server claims
 * it **before** the application's catch-all, deliberately: a customer buying
 * something must never meet a sign-in form. So an admin screen registered at
 * the same id can never render. The request does not reach the single-page
 * application at all.
 *
 * `registerScreen("shop", ShopDashboard)` was exactly that, and it was
 * invisible for three reasons at once. The sidebar links to the *child*
 * (`shop-dashboard`), which works. The same component was registered at both
 * ids, so nothing looked missing. And the shell's own fallback — send a section
 * with no screen of its own to its first child, the behaviour `crm` relies on —
 * was suppressed by the registration that could not work.
 *
 * What it cost: with the storefront on, `/shop` served the public shop to a
 * signed-in admin; with it off, a 404. Found 2026-10-02 by the browser walk,
 * which navigates to every screen the instance says it has. The instance said
 * it had that one.
 *
 * Both halves are read from source rather than listed here, so a module that
 * adds a public prefix or a screen is covered by writing it.
 */
const packages = join(import.meta.dir, "..", "modules");

const modules = readdirSync(packages, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name);

/** The prefixes a module asks the server to serve to the public. */
function publicPrefixes(): { module: string; prefix: string }[] {
  const found: { module: string; prefix: string }[] = [];
  for (const name of modules) {
    const dir = join(packages, name, "src");
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      if (file.endsWith(".test.ts")) continue;
      const text = readFileSync(join(dir, file), "utf8");
      for (const hit of text.matchAll(/prefix:\s*"\/([^"]+)"/g)) {
        found.push({ module: name, prefix: hit[1] as string });
      }
    }
  }
  return found;
}

/** The screen ids a module's own UI registers. */
function screens(): { module: string; id: string }[] {
  const found: { module: string; id: string }[] = [];
  for (const name of modules) {
    const dir = join(packages, name, "ui", "src");
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".tsx"))) {
      const text = readFileSync(join(dir, file), "utf8");
      for (const hit of text.matchAll(/registerScreen\(\s*"([^"]+)"/g)) {
        found.push({ module: name, id: hit[1] as string });
      }
    }
  }
  return found;
}

test("the two lists are both found, so this check has a subject", () => {
  // The failure one level up: a moved directory makes both searches empty and
  // reports agreement. This module has a note about that shape.
  expect(publicPrefixes().length).toBeGreaterThan(0);
  expect(screens().length).toBeGreaterThan(40);
});

test("no screen is registered at a path the public pages own", () => {
  const prefixes = publicPrefixes();
  const taken = new Set(prefixes.map((p) => p.prefix));

  const shadowed = screens()
    .filter((s) => taken.has(s.id))
    .map((s) => {
      const owner = prefixes.find((p) => p.prefix === s.id)?.module;
      return `${s.module} registers a screen "${s.id}", which ${owner} serves to the public at /${s.id}`;
    });

  expect(shadowed).toEqual([]);
});

/**
 * And a section with no screen of its own still has somewhere to go.
 *
 * Removing the shadowed screen is only safe because the shell sends such a
 * section to its first child. If `shop` ever stops having one, `/shop` becomes
 * a dead sidebar entry rather than a redirect — which is the failure this whole
 * file is about, arriving from the other direction.
 */
test("a module whose section is a public prefix has a child to open", () => {
  const taken = new Set(publicPrefixes().map((p) => p.prefix));
  const missing: string[] = [];

  for (const name of modules) {
    const index = join(packages, name, "src", "index.ts");
    if (!existsSync(index)) continue;
    const text = readFileSync(index, "utf8");
    for (const hit of text.matchAll(/registerNav\(\{[^}]*id:\s*"([^"]+)"/g)) {
      const id = hit[1] as string;
      if (!taken.has(id)) continue;
      // A child is a nav entry naming this one as its parent, or an entry in
      // the pages list a section registers beneath itself.
      const hasChild =
        text.includes(`parent: "${id}"`) || text.includes(`"${id}-dashboard"`);
      if (!hasChild) missing.push(`${name}: section "${id}" has no child page`);
    }
  }

  expect(missing).toEqual([]);
});

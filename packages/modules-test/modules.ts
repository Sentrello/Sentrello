import { readdirSync } from "node:fs";
import { join } from "node:path";
import docs from "../modules/mod-docs/src/index";
import documents from "../modules/mod-documents/src/index";
import links from "../modules/mod-links/src/index";
import newsletter from "../modules/mod-newsletter/src/index";
import pos from "../modules/mod-pos/src/index";
import scheduling from "../modules/mod-scheduling/src/index";
import seo from "../modules/mod-seo/src/index";
import shop from "../modules/mod-shop/src/index";
import subscriptions from "../modules/mod-subscriptions/src/index";

/**
 * Every module in this repository, in one place, for the sweeps to walk.
 *
 * Four tests used to keep a list like this of their own, and every one of them
 * had gone stale. The POS was in one of the four; Subscriptions was in none.
 * Two modules that take money, and nothing had ever asked whether they answer a
 * member holding no permission, a stranger, or another business's rows — while
 * the sweeps went on passing, which is the part that makes a hand-written list
 * worse than no list.
 *
 * It stays a written list rather than a directory walk with dynamic imports,
 * because a static import is what makes a missing module a build error instead
 * of a silent skip. The staleness is solved by `every-module-is-swept.test.ts`
 * beside this file, which compares this record against what is actually on
 * disk: adding a package without adding it here fails, and the failure names
 * the package.
 */
export const MODULES = {
  shop,
  scheduling,
  newsletter,
  documents,
  docs,
  seo,
  links,
  pos,
  subscriptions,
};

/** The package directories this repository ships, read from disk. */
export function packageNames(): string[] {
  const dir = join(import.meta.dir, "..", "modules");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("mod-"))
    .map((entry) => entry.name)
    .sort();
}

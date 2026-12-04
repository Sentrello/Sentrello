import { expect, test } from "bun:test";
import { MODULES, packageNames } from "./modules";

/**
 * A module added to this repository joins the sweeps, or this fails.
 *
 * The sweeps that matter most — permission gates, public surface, tenancy —
 * walk a list, and the list was written by hand in each of them. That is how
 * two paid modules came to be in none of it: the POS and Subscriptions were
 * added, every test stayed green, and nothing had ever asked whether either
 * answered a member holding no permission or returned another business's rows.
 *
 * A green suite that is not looking at something is worse than no suite, so the
 * list is now one file and this compares it against the directory. Adding a
 * package without adding it to `MODULES` fails here, and the failure names the
 * package rather than leaving somebody to work out which sweep is short.
 *
 * Matched on the module's own `id` as well as its directory, because the two
 * differ on purpose — `mod-documents` is `documents`, `mod-links` is `links` —
 * and an import bound to the wrong name would satisfy a count but sweep the
 * same module twice.
 */
test("every module package is in the sweep list", () => {
  const onDisk = packageNames();
  // A directory read that comes back empty passes the comparison below it.
  expect(onDisk.length).toBeGreaterThan(5);

  const listed = new Set(Object.values(MODULES).map((m) => m.id));
  const missing = onDisk.filter((dir) => {
    // `mod-documents` is `documents`, `mod-links` is `links`: the prefix goes,
    // and what is left is the id unless the module says otherwise.
    const id = dir.replace(/^mod-/, "");
    return !listed.has(id);
  });

  expect(missing).toEqual([]);
});

test("no module is listed twice under different names", () => {
  const ids = Object.values(MODULES).map((m) => m.id);
  expect(ids.length).toBe(new Set(ids).size);
  // And the list is not short of the directory either, which the test above
  // checks from the other side.
  expect(ids.length).toBe(packageNames().length);
});

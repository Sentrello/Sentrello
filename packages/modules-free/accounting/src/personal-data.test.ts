import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `contractorTaxDetails` is `pro-accounting`'s table, and this package must
 * never query it — not directly, and not by keeping a file around that once
 * did. The registration itself now lives in `contractors.ts`, which left for
 * that package; the tests proving the registration still works travelled
 * with it.
 */

test("this package no longer names pro-accounting's contractor table", () => {
  const path = join(import.meta.dir, "personal-data.ts");
  // Either the file is gone entirely, or — if it still exists for some other
  // reason — it must not reference the table it never should have queried.
  if (!existsSync(path)) return;
  expect(readFileSync(path, "utf8")).not.toContain("contractorTaxDetails");
});

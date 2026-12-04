import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";

/**
 * A bundle may only import what the container links into it.
 *
 * The same guard `pro-core` carries, pointed at this package. pro-core reached
 * production without `@sentrello/email` on its `requires` list once, and
 * without a module that had stopped existing another time — both silently took
 * the whole paid half of the product down. This bundle will grow to import
 * `@sentrello/db` and `@sentrello/auth` directly once the moved code arrives;
 * catching an import the container will not resolve is cheaper done here, on
 * every commit, than on a customer's instance.
 */
const LINKED_BY_THE_CONTAINER = new Set([
  "@sentrello/module-sdk",
  "@sentrello/auth",
  "@sentrello/db",
  "@sentrello/licensing-client",
  "@sentrello/email",
]);

/** `@sentrello/db/portal` is `@sentrello/db`; subpaths ride on the package. */
const packageOf = (specifier: string) =>
  specifier.split("/").slice(0, 2).join("/");

test("pro-accounting imports nothing the container will not resolve", async () => {
  const dir = `${import.meta.dir}`;
  const files = (await readdir(dir)).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );

  const offenders: string[] = [];
  for (const file of files) {
    const source = await Bun.file(`${dir}/${file}`).text();
    for (const match of source.matchAll(/from\s+"(@sentrello\/[^"]+)"/g)) {
      const specifier = match[1] as string;
      if (!LINKED_BY_THE_CONTAINER.has(packageOf(specifier))) {
        offenders.push(`${file} imports ${specifier}`);
      }
    }
  }

  expect(offenders).toEqual([]);
});

/**
 * And this bundle adds no table of its own.
 *
 * Bills, vendor credits, fixed assets, budgets and the journal all live in
 * Core's schema, which classifies every one of them as statutory or not and
 * fails its own suite when a table is in neither. That is why there is no
 * `declareClassification` call in this package — and why
 * `retention-classification.ts` says so on the load path, because silence and
 * absence read identically. This is the ratchet behind that statement: the day
 * somebody adds a `pgTable` to this directory the protection would quietly
 * become nobody's job, and this fails instead.
 */
test("pro-accounting defines no tables, so there is nothing here to classify", async () => {
  const dir = `${import.meta.dir}`;
  const files = (await readdir(dir)).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );

  const defining: string[] = [];
  for (const file of files) {
    const source = await Bun.file(`${dir}/${file}`).text();
    if (/\bpgTable\(|\bpgSchema\(/.test(source)) defining.push(file);
  }

  // A new table here needs a `classifySchema` ratchet over it, the way
  // `retention-classification.test.ts` does in pro-core and pro-projects.
  expect(defining).toEqual([]);
});

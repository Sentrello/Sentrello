import { expect, test } from "bun:test";
import { isClassifiedTable, schemaTableNames } from "@sentrello/module-sdk";

/**
 * Every table in this repository has been looked at, one way or the other.
 *
 * Core's retention facility makes pointing a policy at a statutory table a
 * compile error and refuses it again at runtime, matched by name against one
 * list every repository shares. That protects a table somebody has already
 * thought about. The other half — "this was looked at, and it is not evidence
 * of money" — has to be local: they are this repository's own logs, settings
 * and catalogue rows, and nobody else has an opinion about them.
 *
 * Nothing here asked the question at all until now, and that was not a missing
 * test. `addRetention` refuses a policy pointed at a table no repository has
 * placed, so on a licensed instance **seven bundles failed to start**: shop,
 * scheduling, documents, newsletter, seo, links and pro-core, each throwing
 * on the first policy it tried to register. A walk of that instance found
 * twelve modules loaded and seven dark.
 *
 * So each module declares its own, beside its own schema, and this is the
 * ratchet over the lot of them: a table added tomorrow is in neither list
 * until somebody has decided what losing it would cost.
 *
 * That matters most here, because this repository holds the evidence. A Z
 * closure is a business's record of a day's takings and the single row a tax
 * inspector asks for; the stock layers are an inventory asset's cost basis and
 * the cost of every sale computed from it; the charge attempts are money taken
 * and money that failed.
 */

const ROOT = `${import.meta.dir}/../..`;

/**
 * The declarations, found rather than listed.
 *
 * A hand-written list of imports is the same hole one level up: a module added
 * next month that nobody remembered to add here would be classified by
 * nothing, and this file would pass while saying it had checked everything.
 */
const packages = [
  ...new Bun.Glob("packages/modules/mod-*").scanSync({
    cwd: ROOT,
    onlyFiles: false,
  }),
].sort();

const declared = new Map<
  string,
  { unclassified: string[]; both: string[]; stale: string[]; checked: number }
>();
for (const pkg of packages) {
  const module = (await import(`${ROOT}/${pkg}/src/classification.ts`)) as {
    classification: {
      unclassified: string[];
      both: string[];
      stale: string[];
      checked: number;
    };
  };
  declared.set(pkg, module.classification);
}

/**
 * And the tables each package actually has, read from its schema files rather
 * than from what it declared.
 *
 * Otherwise a schema file left out of a declaration is invisible, which is the
 * live shape of this: the shop keeps its tables in three files, and declaring
 * one of them would have placed a third of them.
 */
const onDisk = new Map<string, { name: string; qualified: string }[]>();
for (const pkg of packages) {
  const all: Record<string, unknown> = {};
  for (const file of new Bun.Glob(`${pkg}/src/schema*.ts`).scanSync(ROOT)) {
    const schema = (await import(`${ROOT}/${file}`)) as Record<string, unknown>;
    // Prefixed: two files may both export `settings`, and a collision would
    // drop a table from the count with nothing saying so.
    for (const [name, value] of Object.entries(schema)) {
      all[`${file}:${name}`] = value;
    }
  }
  onDisk.set(pkg, schemaTableNames(all));
}

test("every module declares what its tables are, and declares all of them", () => {
  // A glob that matched nothing would leave every assertion below iterating
  // an empty map, which is what a pass looks like.
  expect(packages.length).toBeGreaterThan(5);
  expect(declared.size).toBe(packages.length);

  for (const [pkg, gaps] of declared) {
    const here = onDisk.get(pkg) ?? [];
    expect(`${pkg} has tables: ${here.length > 0}`).toBe(
      `${pkg} has tables: true`,
    );
    expect(`${pkg}: ${gaps.checked} of ${here.length} tables`).toBe(
      `${pkg}: ${here.length} of ${here.length} tables`,
    );

    // A new table. Decide what a business could not answer if it were empty
    // two years from now, and name it in `STATUTORY_TABLES` in the module SDK
    // — the shared list — or in that module's own `ORDINARY_TABLES`.
    expect(`${pkg}: ${gaps.unclassified.join(", ")}`).toBe(`${pkg}: `);
    // In both, which is somebody having decided twice and differently.
    expect(`${pkg}: ${gaps.both.join(", ")}`).toBe(`${pkg}: `);
    // And a name left behind by a table that has been renamed or removed,
    // which would quietly stop guarding anything.
    expect(`${pkg}: ${gaps.stale.join(", ")}`).toBe(`${pkg}: `);

    // The declaration is the thing the running instance depends on, so it is
    // asked the question the loader asks rather than trusted to have worked.
    for (const table of here) {
      expect(
        isClassifiedTable({
          [Symbol.for("drizzle:Name")]: table.name,
          ...(table.qualified.includes(".")
            ? { [Symbol.for("drizzle:Schema")]: table.qualified.split(".")[0] }
            : {}),
        } as unknown as Parameters<typeof isClassifiedTable>[0]),
      ).toBe(true);
    }
  }
});

/**
 * And that the declarations found every table there is.
 *
 * A `schema*.ts` under a package's `src` is a convention, and a convention is
 * what the next module breaks. A module whose tables live in `tables.ts` is a
 * module nothing above classifies, and the failure would be silent: a schema
 * nobody imported contributes no unclassified tables.
 */
test("no table is defined outside a schema file", async () => {
  const stray: string[] = [];
  for (const file of new Bun.Glob(
    "packages/modules/mod-*/src/**/*.ts",
  ).scanSync(ROOT)) {
    if (/\/schema[^/]*\.ts$/.test(file) || file.endsWith(".test.ts")) continue;
    const source = await Bun.file(`${ROOT}/${file}`).text();
    // How the modules here declare one: `pgTable("x", …)` in the public
    // schema, or `shop.table("x", …)` in a schema of the module's own.
    if (/\bpgTable\s*\(|\.table\s*\(\s*["'`]/.test(source)) stray.push(file);
  }
  // Move it into that package's `schema.ts`, or add a schema file the
  // package's `classification.ts` declares alongside the others.
  expect(stray).toEqual([]);
});

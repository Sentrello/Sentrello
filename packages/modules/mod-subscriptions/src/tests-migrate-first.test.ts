import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";

/**
 * A test that reads a module's own tables has to create them first.
 *
 * Every module keeps its tables in its own Postgres schema, made by
 * `runModuleMigrations` rather than by Core's migration run. A test file that
 * touches those tables without calling it passes on any database a sibling
 * file has already migrated — which is every working checkout — and fails on
 * a fresh one, where Bun runs test files in parallel and this one may be
 * first.
 *
 * That is how Pro's CI was red from 19 to 21 September: five failures, all of
 * them `relation "projects.projects" does not exist`, none of them anything
 * to do with what was under test, and none reproducible locally. Two files in
 * this repository had the same gap. The rule is checked here rather than
 * remembered — and each module's migration table has its own name, so the
 * check is for the call, not for a name it would have to know.
 *
 * Only files that import values from a schema module *and* go to the database
 * are asked for it: a file reading table metadata for a type-level assertion
 * touches nothing.
 */
const IMPORTS_SCHEMA = /^import \{[^}]*\} from "\.\/[a-z-]*schema"/m;
const USES_DB = /\bdb\.(insert|select|delete|update|execute)/;

test("a test using its module's tables runs that module's migrations", () => {
  const missing: string[] = [];
  const packages = readdirSync(`${import.meta.dir}/../..`, {
    withFileTypes: true,
  }).filter((entry) => entry.isDirectory());

  for (const pkg of packages) {
    const dir = `${import.meta.dir}/../../${pkg.name}/src`;
    let files: string[];
    try {
      files = readdirSync(dir).filter((name) => name.endsWith(".test.ts"));
    } catch {
      continue; // a package with no src, which is not this rule's business
    }
    for (const name of files) {
      const source = readFileSync(`${dir}/${name}`, "utf8");
      if (!IMPORTS_SCHEMA.test(source) || !USES_DB.test(source)) continue;
      if (!source.includes("runModuleMigrations")) {
        missing.push(`${pkg.name}/src/${name}`);
      }
    }
  }

  expect(missing).toEqual([]);
});

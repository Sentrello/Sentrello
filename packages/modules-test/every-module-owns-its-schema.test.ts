import { describe, expect, test } from "bun:test";
/**
 * Every optional module keeps its tables in a schema of its own.
 *
 * This is what makes uninstall possible at all. Removing a module has to be
 * `DROP SCHEMA <id> CASCADE` plus that module's own migrations table — one
 * statement against a boundary Postgres enforces. The alternative is a list of
 * table names kept by hand, and the first person to add a table and forget the
 * list is the person who leaves a customer's database with rows in it after
 * they asked for the module to be gone.
 *
 * Booking, Documentation and Storage kept 25 tables in `public` until
 * 24 September 2026, mixed in with core's invoices and contacts. Booking's
 * were already named `scheduling_*`, which reads like a boundary and is not
 * one: a prefix is a convention, and a convention cannot be dropped.
 *
 * So this is the check that stops the next one. It reads the source rather than
 * the database, because a module with no test database configured still must
 * not be able to introduce the problem.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const here = join(import.meta.dir, "..", "modules");
const modules = readdirSync(here, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name.startsWith("mod-"))
  .map((d) => d.name)
  .filter((name) => existsSync(join(here, name, "src/schema.ts")));

describe("every optional module owns its schema", () => {
  test("there are modules to check at all", () => {
    // A glob that matches nothing passes every assertion under it.
    expect(modules.length).toBeGreaterThan(5);
  });

  for (const name of modules) {
    const source = readFileSync(join(here, name, "src/schema.ts"), "utf8");

    test(`${name} declares a pgSchema`, () => {
      expect(source).toContain("pgSchema(");
    });

    test(`${name} defines no table directly in public`, () => {
      /*
       * `pgTable` imported from the ORM builds a table in `public`. Modules
       * here alias it to `<schema>.table` instead, so the import is the tell:
       * if it is still in the import list, some table is still in public.
       */
      const importBlock = source.slice(
        0,
        source.indexOf('from "@sentrello/db/orm"'),
      );
      expect(importBlock).not.toMatch(/^\s*pgTable,\s*$/m);
    });
  }
});

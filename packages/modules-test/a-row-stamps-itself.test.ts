/**
 * A column called `updated_at` says when the row last changed, or it says
 * nothing.
 *
 * Drizzle's `defaultNow()` fires on insert and never again, so an update that
 * does not set the column leaves it describing the insert. Twenty-one writes in
 * this repository did exactly that when this was written — a subscriber
 * unsubscribing, a document renamed, a template made the default — and one of
 * them was on a screen that prints the date. Nothing notices, because the column
 * is right wherever somebody remembered, which is worse than being wrong
 * everywhere: it reads correctly in testing and is quietly stale in the cases
 * that matter.
 *
 * The stamp belongs to the database, so each module's migration adds a trigger.
 * This asks whether every table that keeps the column actually has one, of the
 * catalogue rather than of a list written here — so a table added next month is
 * covered by a test written today. The schemas it looks in are read from the
 * source for the same reason.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { db, sql } from "@sentrello/db";

const ROOT = join(import.meta.dir, "..", "..");

function sources(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === "dist" || name.startsWith("."))
      continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

/** This repository's own Postgres schemas, read from where they are declared. */
function ours(): string[] {
  const found = new Set<string>();
  for (const path of sources(join(ROOT, "packages", "modules"))) {
    if (!path.endsWith("schema.ts")) continue;
    for (const match of readFileSync(path, "utf8").matchAll(
      /pgSchema\("(\w+)"\)/g,
    )) {
      if (match[1]) found.add(match[1]);
    }
  }
  return [...found].sort();
}

const schemas = ours();

test("the source was read, so this is checking something", () => {
  // A regex that stops matching would leave every schema below unexamined.
  expect(schemas.length).toBeGreaterThan(1);
});

test("every table that keeps the column has the trigger", async () => {
  const rows = (await db.execute(sql`
    select c.table_schema as schema_name,
           c.table_name as table_name,
           exists (
             select 1 from pg_trigger g
             join pg_class k on k.oid = g.tgrelid
             join pg_namespace n on n.oid = k.relnamespace
             join pg_proc p on p.oid = g.tgfoid
             where n.nspname = c.table_schema
               and k.relname = c.table_name
               and not g.tgisinternal
               and p.proname = 'stamp_updated_at'
           ) as stamped
    from information_schema.columns c
    where c.column_name = 'updated_at'
      and c.table_schema in ${sql.raw(`(${schemas.map((s) => `'${s}'`).join(", ")})`)}
    order by 1, 2
  `)) as unknown as {
    schema_name: string;
    table_name: string;
    stamped: boolean;
  }[];

  // A corpus this small means the migrations have not run — see the test
  // database preload for why a sweep refuses rather than agrees.
  expect(rows.length).toBeGreaterThan(5);
  expect(
    rows
      .filter((r) => !r.stamped)
      .map((r) => `${r.schema_name}.${r.table_name}`),
  ).toEqual([]);
});

/**
 * Every module's tables, made once and in order.
 *
 * Each module owns a Postgres schema and its own migration history, in a
 * table whose name is the module's own — `__drizzle_migrations_docs`,
 * `_subscriptions`, `_pro_links`, and so on, no two spelled the same way.
 * Tests call `runModuleMigrations` themselves, which is right for a database
 * that already has the schemas and wrong for a fresh one: Bun runs test files
 * in parallel, so a dozen of them issue `CREATE SCHEMA` at the same moment and
 * lose the race to each other.
 *
 * That is what a first CI run over the modules found — 105 failures, all of
 * them `relation "newsletter.subscribers" does not exist` or a sibling, and
 * none reproducible on a working checkout, where some earlier run made the
 * tables months ago.
 *
 * The platform's own tables come first and are not made here: `bun run
 * db:migrate` runs `packages/db/src/migrate.ts` and then this.
 *
 * The list of modules is not kept here. Every module already declares its own
 * `migrations: { dir, table }` so the host can create its tables at load; this
 * reads that declaration, which is the same thing a running instance uses and
 * cannot drift from it.
 *
 *   bun run scripts/migrate-modules.ts
 */
import { existsSync, readdirSync } from "node:fs";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import type { SentrelloModule } from "@sentrello/module-sdk";

const here = `${import.meta.dir}/../packages/modules`;
const packages = readdirSync(here)
  .sort()
  .filter((name) => existsSync(`${here}/${name}/src/index.ts`));

let made = 0;
for (const name of packages) {
  const entry = `${here}/${name}/src/index.ts`;
  let mod: SentrelloModule;
  try {
    mod = (await import(entry)).default as SentrelloModule;
  } catch (error) {
    console.error(`  ${name}: could not be loaded — ${error}`);
    process.exit(1);
  }
  const migrations = mod?.migrations;
  if (!migrations) {
    console.log(`  ${name}: no migrations of its own`);
    continue;
  }
  // Serially, deliberately: concurrency here is the thing being fixed.
  await runModuleMigrations(migrations.dir, migrations.table);
  console.log(`  ${name}: ${migrations.table}`);
  made += 1;
}
console.log(`${made} module(s) migrated`);

/*
 * Said and then stopped.
 *
 * The migration helper opens a connection and keeps it, which is right for a
 * server and wrong for a script: this printed its last line and then sat
 * there, so anybody running it by hand waited for something that had already
 * finished, and anything running it in a pipeline waited for ever.
 *
 * Production does not use this path — the server migrates in-process as it
 * boots — so the exit is about the person at a terminal.
 */
process.exit(0);

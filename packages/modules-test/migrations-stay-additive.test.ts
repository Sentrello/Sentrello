import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * A migration may add. From v1 it may not take away.
 *
 * Rollback is the whole safety net under an update: `sentrello rollback` puts
 * the *previous* release back against the database the newer one migrated, and
 * that only works while every migration is additive. Drop a column and the
 * older code selecting it fails on every request; drop a table and it fails at
 * boot. The customer is then holding a version that will not run and a version
 * they just rolled back from, which is the worst place an update can leave
 * somebody.
 *
 * Until now that was a sentence in the runbook asking whoever reviews a
 * release to check. This is the same rule, mechanised, across every module's
 * migrations.
 *
 * **Taking a column out of the product is harder than it reads, and this said
 * otherwise until 3 October.** It said: two releases — stop reading it, ship,
 * drop it a release later, by which time the version a rollback lands on no
 * longer wants it. That is the right rule and it cannot be followed here,
 * because with Drizzle "stop reading it" is not a code change with no schema
 * consequence. `select()` asks for every column the TypeScript schema
 * declares, so the first half means deleting the declaration — and the moment
 * it is deleted, the generator's next run emits the `DROP COLUMN` whether
 * anybody asked for it or not. The two halves arrive together however they are
 * written.
 *
 * So there are two honest answers, and the first is usually right:
 *
 * 1. **Leave a dead column declared.** An always-NULL column costs a few bytes
 *    a row and nothing else, and it keeps every rollback target working.
 *    `pos.tickets.table_id` is the worked example — see its comment in
 *    `mod-pos/src/schema.ts`, which is where this reasoning was first written
 *    down.
 * 2. **If it genuinely must go**, the declaration comes out, the generated
 *    `DROP COLUMN` is removed from the `.sql` by hand and the generated
 *    snapshot is kept. Schema and snapshot then agree that the column is gone
 *    while upgraded databases still have it, invisible to everything — and a
 *    later release can drop it for real. The price is that fresh and upgraded
 *    databases differ, and that the column's *name* can never be reused on
 *    that table: re-adding it would succeed on a fresh install and fail on an
 *    upgraded one. Write it down in the migration if you do this.
 *
 * The block here is on dropping and shipping in one step, which is what makes
 * either of those a decision rather than an accident.
 */
const here = join(import.meta.dir, "..", "modules");

/**
 * Written before the product had a single instance in the field.
 *
 * Every one of these is a real drop, and every one was safe for exactly one
 * reason: nobody was running the release it would have rolled back to. That
 * reason expires at v1, which is why they are listed by name rather than
 * pattern-matched away — a list somebody has to add to is a list somebody has
 * to think about.
 */
const BEFORE_ANY_INSTANCE: Record<string, string> = {
  "mod-links/drizzle/0004_a_default_domain_nothing_set.sql":
    "a per-domain default flag nothing read",
  "mod-shop/drizzle/0004_shop_stops_keeping_its_own_processor.sql":
    "the shop's own payment accounts, once Payments owned them",
  "mod-documents/drizzle/0002_hesitant_marvel_apes.sql":
    "a share token replaced by its hash",
  "mod-newsletter/drizzle/0002_lists_carry_the_form_now.sql":
    "the module's own forms table, once lists carried the form",
  "mod-newsletter/drizzle/0006_one_bounce_rule_becomes_three.sql":
    "one bounce rule replaced by three columns",
};

/** `DROP COLUMN`, `DROP TABLE`, a rename, or a type change that can narrow. */
const DESTRUCTIVE =
  /\b(?:DROP\s+(?:COLUMN|TABLE)|RENAME\s+(?:COLUMN|TO)|ALTER\s+COLUMN\s+\S+\s+SET\s+DATA\s+TYPE)\b/i;

/** Every migration in the repository, as `<module>/drizzle/<file>`. */
function migrations(): { name: string; sql: string }[] {
  const found: { name: string; sql: string }[] = [];
  for (const entry of readdirSync(here, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(here, entry.name, "drizzle");
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql"))) {
      found.push({
        name: `${entry.name}/drizzle/${file}`,
        sql: readFileSync(join(dir, file), "utf8"),
      });
    }
  }
  return found;
}

test("there are migrations to read", () => {
  // A glob matching nothing passes every assertion under it.
  expect(migrations().length).toBeGreaterThan(20);
});

test("no migration takes something away that a rollback would want", () => {
  const destructive = migrations()
    .filter(({ sql }) =>
      // Comments explain; they do not run.
      sql
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .some((line) => DESTRUCTIVE.test(line)),
    )
    .map(({ name }) => name)
    .filter((name) => !(name in BEFORE_ANY_INSTANCE));

  expect(
    destructive,
    `these drop or rename something, so rolling back to the release before them leaves code reading a column that is gone:\n    ${destructive.join("\n    ")}\n\nSplit it across two releases, or add the file to BEFORE_ANY_INSTANCE with the reason if it truly predates every instance.`,
  ).toEqual([]);
});

test("every excused migration still exists", () => {
  /*
   * An excuse for a file nobody can find is an excuse that has outlived what
   * it excused — usually a rename, and the new name goes unchecked.
   */
  const gone = Object.keys(BEFORE_ANY_INSTANCE).filter(
    (name) => !existsSync(join(here, name)),
  );
  expect(gone).toEqual([]);
});

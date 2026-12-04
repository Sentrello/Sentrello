import { expect, test } from "bun:test";
import { db, sql } from "@sentrello/db";

/**
 * The test database has Core's migrations, and not only this repo's.
 *
 * This repository's suite runs against a database that Core's migrations
 * must also have been applied to — every module writes to Core's tables,
 * and Core's constraints are what several tests are *about*.
 *
 * On 27 September that was not true of any of them, and it cost two
 * rounds. Core added a foreign key from every business table to
 * `organizations`; this repository's test database had 104 of the 177 and
 * none of Core's, including the one on `contacts`. Eleven tests — each proving that an id
 * belonging to another business is refused — passed locally and failed in
 * CI, which links Core and therefore had the constraint. The suite
 * reported green against a database missing the very thing under test,
 * which is not a verification of anything.
 *
 * Checked by a shape rather than a migration count, because a count says
 * "something is behind" and a missing foreign key says which. If this
 * fails, run Core's migrations against this database:
 *
 *   cd ~/Documents/GitHub/Sentrello && DATABASE_URL=<this one> bun run db:migrate
 */
test("Core's migrations have been run against this test database", async () => {
  const [row] = (await db.execute(sql`
    SELECT count(*)::int AS n
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_class ft ON ft.oid = c.confrelid
    WHERE c.contype = 'f'
      AND ft.relname = 'organizations'
      AND t.relname = 'contacts'
  `)) as unknown as { n: number }[];

  expect(
    row?.n ?? 0,
    "this database has no foreign key from contacts to organizations, so Core's migrations have not been run against it — a suite that passes here has not tested what CI tests",
  ).toBeGreaterThan(0);
});

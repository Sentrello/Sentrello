import { expect, test } from "bun:test";
import { db } from "@sentrello/db";
import { sql } from "drizzle-orm";
import { isMissingTable } from "./providers";

/**
 * A fresh install's first boot is not an error.
 *
 * Authentication is built before the installer's migrations have run, so the
 * stored sign-in provider was read from a table that did not exist yet, and
 * every new instance logged `relation "auth_providers" does not exist` with a
 * stack trace. Asked of the real driver, because the shape of its error is
 * the thing being relied on.
 */
test("a table that is not there yet is told apart from a real fault", async () => {
  const failure = async (query: ReturnType<typeof sql>) => {
    try {
      await db.execute(query);
    } catch (err) {
      return err;
    }
    throw new Error("the query was expected to fail");
  };

  expect(
    isMissingTable(await failure(sql`select 1 from a_table_nobody_made_yet`)),
  ).toBe(true);
  // A column that is not there is a fault in the code, and stays loud.
  expect(
    isMissingTable(
      await failure(sql`select no_such_column from organizations`),
    ),
  ).toBe(false);
  expect(isMissingTable(new Error("connect ECONNREFUSED"))).toBe(false);
  expect(isMissingTable(undefined)).toBe(false);
});

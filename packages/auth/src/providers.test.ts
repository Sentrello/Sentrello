import { expect, test } from "bun:test";
import { db } from "@sentrello/db";
import { sql } from "drizzle-orm";
import { isMissingTable, storedProvider } from "./providers";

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

/**
 * And the database's log stays clean too.
 *
 * Catching the error silenced the application and not Postgres, which writes
 * an ERROR line for every failed statement whoever catches it. So the table
 * is asked after first, and where it is absent the read is never sent.
 *
 * Proved by what a failed statement does to its transaction: it aborts it,
 * caught or not. A search path with no tables on it is a database before its
 * first migration, and the transaction is still usable afterwards only if
 * nothing in it failed.
 */
test("a table that is not there yet is not read", async () => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local search_path to pg_catalog`);
    expect(await storedProvider("google")).toBeNull();
    const [row] = await tx.execute(sql`select 1 as ok`);
    expect(row?.ok).toBe(1);
  });
});

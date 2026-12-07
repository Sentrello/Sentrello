import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { db, poolSize } from "./client";

/**
 * A transaction holds one pooled connection, and `db` inside its body must
 * not ask the pool for another. Ten bills entered at once on a pool of two
 * each held a connection and waited for a second, and every request on the
 * instance hung. See the note on `db` in client.ts.
 */

/** Fails in seconds rather than at the suite's thirty. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`still waiting after ${ms}ms`)), ms),
    ),
  ]);
}

test("more transactions at once than the pool holds, each reading through db, all finish", async () => {
  const many = Array.from({ length: poolSize() + 2 }, () =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      await db.execute(sql`select 1`);
      return true;
    }),
  );
  expect(await within(5_000, Promise.all(many))).toHaveLength(poolSize() + 2);
});

test("a read through db inside a transaction is on the transaction's connection", async () => {
  // A temporary table exists only on the connection that made it.
  const seen = await db.transaction(async (tx) => {
    await tx.execute(
      sql`create temporary table joined_probe (n int) on commit drop`,
    );
    await tx.execute(sql`insert into joined_probe values (1)`);
    return db.execute(sql`select count(*)::int as n from joined_probe`);
  });
  expect((seen as unknown as { n: number }[])[0]?.n).toBe(1);
});

test("work a transaction left running uses the pool once it has finished", async () => {
  let late: Promise<unknown> | undefined;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select 1`);
    late = Bun.sleep(50).then(() => db.execute(sql`select 1`));
  });
  await expect(within(5_000, late as Promise<unknown>)).resolves.toBeDefined();
});

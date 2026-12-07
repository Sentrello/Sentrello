import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { afterCommit, db, poolSize } from "./client";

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

/*
 * Two savepoints side by side in one transaction. The driver never releases
 * one that succeeded, so the first to fail rolled back to its own name and
 * took the other's finished write with it. They now take turns.
 */
for (const how of ["db", "tx"] as const) {
  test(`a savepoint that fails beside another keeps the other's write (${how}.transaction)`, async () => {
    const seen = await db.transaction(async (tx) => {
      await tx.execute(
        sql`create temporary table side_probe (n int) on commit drop`,
      );
      const on = how === "db" ? db : tx;
      await Promise.allSettled([
        on.transaction(async (sp) => {
          await sp.execute(sql`insert into side_probe values (1)`);
          await sp.execute(sql`select pg_sleep(0.05)`);
          throw new Error("this one fails, after the other has finished");
        }),
        on.transaction(async (sp) => {
          await sp.execute(sql`insert into side_probe values (2)`);
        }),
      ]);
      return db.execute(sql`select n from side_probe order by n`);
    });
    expect((seen as unknown as { n: number }[]).map((r) => r.n)).toEqual([2]);
  });
}

test("savepoints one after another, and one inside another, still work", async () => {
  const seen = await db.transaction(async (tx) => {
    await tx.execute(
      sql`create temporary table nested_probe (n int) on commit drop`,
    );
    await db.transaction(async () => {
      await db.execute(sql`insert into nested_probe values (1)`);
      await db
        .transaction(async () => {
          await db.execute(sql`insert into nested_probe values (2)`);
          throw new Error("inner rolls back");
        })
        .catch(() => {});
    });
    await db.transaction(async () => {
      await db.execute(sql`insert into nested_probe values (3)`);
    });
    return db.execute(sql`select n from nested_probe order by n`);
  });
  expect((seen as unknown as { n: number }[]).map((r) => r.n)).toEqual([1, 3]);
});

test("afterCommit waits for the commit, and is dropped by a rollback", async () => {
  const ran: string[] = [];
  await db.transaction(async () => {
    await afterCommit(() => ran.push("committed"));
    expect(ran).toEqual([]);
    await db
      .transaction(async () => {
        await afterCommit(() => ran.push("savepoint rolled back"));
        throw new Error("no");
      })
      .catch(() => {});
  });
  await db
    .transaction(async () => {
      await afterCommit(() => ran.push("transaction rolled back"));
      throw new Error("no");
    })
    .catch(() => {});
  await afterCommit(() => ran.push("outside"));
  expect(ran).toEqual(["committed", "outside"]);
});

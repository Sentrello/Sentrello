import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { db, sql } from "@sentrello/db";

/**
 * The backfill in `0028`, run against rows that look like the old world.
 *
 * Settlement moved from `pos.tips` to `pos.tip_shares`, and the readers moved
 * with it. On an instance that had already paid tips out, every one of them
 * would come back as owed the moment it upgraded — and be paid a second time —
 * unless the migration copies each settled tip's payment onto its own shares
 * first. That statement is the whole of the protection, and it runs once, on
 * somebody else's database, where nobody is watching.
 *
 * So it is exercised here, read out of the migration file rather than retyped:
 * a copy in a test is a copy that passes after the original is edited. Rows are
 * put into the pre-migration shape by hand — paid on the tip, unpaid on its
 * shares — which is exactly what an upgrading instance holds.
 */
const BACKFILL = (() => {
  const file = `${import.meta.dir}/../drizzle/0028_a_share_is_what_somebody_is_owed.sql`;
  const statement = readFileSync(file, "utf8")
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .find((part) => part.includes('UPDATE "pos"."tip_shares"'));
  if (!statement) throw new Error("0028 no longer carries the backfill");
  return statement;
})();

test("a tip already handed over stays handed over, share by share", async () => {
  const org = `backfill-${crypto.randomUUID().slice(0, 8)}`;
  const paidAt = new Date("2026-09-01T12:00:00Z");

  await db.execute(sql`
    insert into organizations (id, name, slug, created_at)
    values (${org}, ${org}, ${org}, now())
  `);
  try {
    // A ticket to hang the tip off, because the tip's own foreign key wants one.
    const ticket = crypto.randomUUID();
    await db.execute(sql`
      insert into pos.tickets (id, organization_id, number, status)
      values (${ticket}::uuid, ${org}, 'BF-1', 'closed')
    `);

    const tip = crypto.randomUUID();
    await db.execute(sql`
      insert into pos.tips
        (id, organization_id, ticket_id, user_id, amount_cents, paid_at, paid_by)
      values (${tip}::uuid, ${org}, ${ticket}::uuid, 'someone', 1000,
              ${paidAt.toISOString()}, 'a-manager')
    `);

    // Three shares, none of them settled: the shape the old code left behind.
    for (const [to, cents] of [
      ["server", 600],
      ["bar", 200],
      ["house", 200],
    ] as const) {
      await db.execute(sql`
        insert into pos.tip_shares
          (organization_id, tip_id, paid_to, amount_cents)
        values (${org}, ${tip}::uuid, ${to}, ${cents})
      `);
    }

    const owed = async () =>
      (
        (await db.execute(sql`
          select count(*)::int as n from pos.tip_shares
           where tip_id = ${tip}::uuid and paid_at is null
        `)) as unknown as { n: number }[]
      )[0]?.n ?? -1;

    // Every one of them owed, which is the double payment waiting to happen.
    expect(await owed()).toBe(3);

    await db.execute(sql.raw(BACKFILL));

    expect(await owed()).toBe(0);
    const [row] = (await db.execute(sql`
      select distinct paid_by, paid_at from pos.tip_shares
       where tip_id = ${tip}::uuid
    `)) as unknown as { paid_by: string; paid_at: Date }[];
    expect(row?.paid_by).toBe("a-manager");
    expect(new Date(row?.paid_at as unknown as string).toISOString()).toBe(
      paidAt.toISOString(),
    );
  } finally {
    await db.execute(sql`delete from organizations where id = ${org}`);
  }
});

/** And a tip nobody has paid is left alone, which is the other half. */
test("an unpaid tip's shares are untouched by the backfill", async () => {
  const org = `backfill-open-${crypto.randomUUID().slice(0, 8)}`;
  await db.execute(sql`
    insert into organizations (id, name, slug, created_at)
    values (${org}, ${org}, ${org}, now())
  `);
  try {
    const ticket = crypto.randomUUID();
    const tip = crypto.randomUUID();
    await db.execute(sql`
      insert into pos.tickets (id, organization_id, number, status)
      values (${ticket}::uuid, ${org}, 'BF-2', 'closed')
    `);
    await db.execute(sql`
      insert into pos.tips
        (id, organization_id, ticket_id, user_id, amount_cents)
      values (${tip}::uuid, ${org}, ${ticket}::uuid, 'someone', 500)
    `);
    await db.execute(sql`
      insert into pos.tip_shares (organization_id, tip_id, paid_to, amount_cents)
      values (${org}, ${tip}::uuid, 'server', 500)
    `);

    await db.execute(sql.raw(BACKFILL));

    const [row] = (await db.execute(sql`
      select paid_at from pos.tip_shares where tip_id = ${tip}::uuid
    `)) as unknown as { paid_at: Date | null }[];
    expect(row?.paid_at).toBeNull();
  } finally {
    await db.execute(sql`delete from organizations where id = ${org}`);
  }
});

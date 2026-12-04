import { expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { schedulingFigures } from "./index";

/**
 * The summary answers at all.
 *
 * It is a panel on the platform dashboard, and it was one of three that
 * answered "Something went wrong" — a `Date` handed straight into a raw `sql`
 * template, which the driver refuses before Postgres ever sees it. A diary
 * with nothing in it is enough to catch that: the query still runs.
 */
test("a diary with nothing in it still answers", async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );
  const suffix = crypto.randomUUID().slice(0, 8);
  const [org] = await db
    .insert(schema.organizations)
    .values({
      id: crypto.randomUUID(),
      name: `Booking summary ${suffix}`,
      slug: `booking-summary-${suffix}`,
      createdAt: new Date(),
    })
    .returning();
  if (!org) throw new Error("could not create organization");

  try {
    const figures = await schedulingFigures(org.id);
    expect(figures.length).toBe(5);
    expect(figures.every((f) => f.value === 0)).toBe(true);
  } finally {
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org.id));
  }
});

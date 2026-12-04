import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { dateOverrides, scheduleIntervals, schedules } from "./schema";

/** The row an insert just made: `.returning()` is typed as a list of them. */
function only<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("an insert returned no row");
  return row;
}
/**
 * What a closed business leaves behind.
 *
 * `scheduling_schedule_intervals` and `scheduling_date_overrides` carry no
 * `organization_id` — they belong to the schedule, and the schedule belongs
 * to the business — so the sweep that keyed every business table to
 * `organizations` on 2026-09-27 went past them. With no key to the schedule
 * either, closing a business deleted the schedules and left the hours:
 * "Tuesdays, nine to twelve" for a calendar nobody has.
 *
 * Deleted straight from the table here, never through the route. The route
 * removes both by hand before it removes the schedule, and that hand-tidying
 * is exactly what kept this quiet.
 */

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );
});

const orgIds = new Set<string>();

afterAll(async () => {
  await dropOrganization(...orgIds);
});

async function makeSchedule() {
  const organizationId = crypto.randomUUID();
  await makeOrganization(organizationId);
  orgIds.add(organizationId);

  const schedule = only(
    await db
      .insert(schedules)
      .values({ organizationId, name: "Consultations" })
      .returning(),
  );
  await db.insert(scheduleIntervals).values({
    scheduleId: schedule.id,
    weekday: 2,
    startsAt: "09:00",
    endsAt: "12:00",
  });
  await db
    .insert(dateOverrides)
    .values({ scheduleId: schedule.id, onDate: "2026-12-24", closed: true });

  return { organizationId, schedule };
}

const left = async (scheduleId: string) => ({
  intervals: (
    await db
      .select()
      .from(scheduleIntervals)
      .where(eq(scheduleIntervals.scheduleId, scheduleId))
  ).length,
  overrides: (
    await db
      .select()
      .from(dateOverrides)
      .where(eq(dateOverrides.scheduleId, scheduleId))
  ).length,
});

test("deleting a schedule takes its hours and its exceptions", async () => {
  const { schedule } = await makeSchedule();
  expect(await left(schedule.id)).toEqual({ intervals: 1, overrides: 1 });

  await db.delete(schedules).where(eq(schedules.id, schedule.id));

  expect(await left(schedule.id)).toEqual({ intervals: 0, overrides: 0 });
});

test("closing a business leaves no hours behind", async () => {
  const { organizationId, schedule } = await makeSchedule();

  // The delete with no route behind it, and so no hand-tidying: two levels of
  // cascade, organization to schedule to interval.
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, organizationId));

  expect(await left(schedule.id)).toEqual({ intervals: 0, overrides: 0 });
});
